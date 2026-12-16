import {
  type AdminStaffListPage,
  type AdminStaffListQuery,
  type ReplaceStaffRoles,
  type RevokeAllStaffSessionsResponse,
  type StaffAccountDetail,
  SUPER_ADMIN_ROLE_SLUG,
  type UpdateStaffLinkedUser,
} from '@lern/contracts';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION, pgErrorCode } from '../shared/database/pg-error';
import { decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from '../shared/pagination/cursor';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { AdminStaffRepository, type LockedStaffUser } from './admin-staff.repository';
import {
  canAssignRolesToStaff,
  canManageStaffAccount,
  hasOtherActiveSuperAdmin,
  isSelfAction,
  type StaffAccountTarget,
  type StaffActor,
  type StaffRole,
} from './domain/attribute-rules';

const unique = (ids: readonly string[]) => [...new Set(ids)];
// One pass, so an escaped backslash is never escaped again
const likePattern = (search: string) => `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const roleView = (roles: readonly StaffRole[]) => ({ roleIds: roles.map((r) => r.id).sort(), roleSlugs: roles.map((r) => r.slug).sort() });

type Locked = { actor: StaffActor; target: StaffAccountTarget; row: LockedStaffUser; lockedIds: string[]; nextRoles: StaffRole[] };

// Staff account writes. Each takes its locks in one order (staff_users rows in id order, then staff_roles rows in id
// order), reloads the actor and the target after them (the guard's copy may be stale by then), checks
// canManageStaffAccount, and writes its audit line in the same transaction.
@Injectable()
export class AdminStaffService {
  constructor(
    private readonly db: DataSource,
    private readonly staff: AdminStaffRepository,
    private readonly roles: AdminRolesRepository,
    private readonly audit: AdminAuditRepository,
  ) {}

  async list(query: AdminStaffListQuery): Promise<AdminStaffListPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    const search = query.search === undefined ? null : likePattern(query.search);
    // One row past the page says whether there is a next page
    const rows = await this.staff.list(this.db, query, search, after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  async get(id: string): Promise<StaffAccountDetail> {
    const detail = await this.staff.detail(this.db.manager, id.toLowerCase());
    if (!detail) throw new NotFoundException('Staff member not found');
    return detail;
  }

  async disable(actorId: string, rawId: string, reason: string, ip: string): Promise<StaffAccountDetail> {
    return this.locked(actorId, rawId, { superAdmins: true, requireView: true }, async (tx, { target, lockedIds }) => {
      const superAdmins = await this.staff.effectiveSuperAdmins(tx, lockedIds);
      if (superAdmins.includes(target.id) && !hasOtherActiveSuperAdmin(superAdmins, target.id)) {
        throw new ConflictException('The last active super admin cannot be disabled');
      }
      const changed = await this.staff.setStatus(tx, target.id, 'disabled');
      if (!changed) throw new ConflictException('Staff member is already disabled');
      // Same transaction: no session outlives the disable, and enabling again brings none back
      const revokedSessionCount = await this.staff.revokeAllSessions(tx, target.id);
      await this.audit.append(tx, {
        ...this.entry(actorId, ip, 'staff.disable', target.id, reason),
        before: { status: 'active', disabledAt: null },
        after: { status: 'disabled', disabledAt: changed.disabledAt, revokedSessionCount },
      });
      return (await this.staff.detail(tx, target.id))!;
    });
  }

  async enable(actorId: string, rawId: string, reason: string | undefined, ip: string): Promise<StaffAccountDetail> {
    return this.locked(actorId, rawId, { requireView: true }, async (tx, { target, row }) => {
      if (!(await this.staff.setStatus(tx, target.id, 'active'))) throw new ConflictException('Staff member is already active');
      await this.audit.append(tx, {
        ...this.entry(actorId, ip, 'staff.enable', target.id, reason),
        before: { status: 'disabled', disabledAt: row.disabledAt },
        after: { status: 'active', disabledAt: null },
      });
      return (await this.staff.detail(tx, target.id))!;
    });
  }

  async replaceRoles(actorId: string, rawId: string, dto: ReplaceStaffRoles, ip: string): Promise<StaffAccountDetail> {
    return this.locked(actorId, rawId, { nextRoleIds: dto.roleIds, requireView: true }, async (tx, { actor, target, nextRoles }) => {
      if (!canAssignRolesToStaff(actor, target.id, target.roles, nextRoles)) throw new ForbiddenException();
      const remove = target.roles.filter((r) => !dto.roleIds.includes(r.id)).map((r) => r.id);
      const add = dto.roleIds.filter((id) => !target.roles.some((r) => r.id === id));
      await this.staff.replaceRoles(tx, target.id, remove, add, actorId);
      await this.audit.append(tx, {
        ...this.entry(actorId, ip, 'staff.roles.replace', target.id, dto.reason),
        before: roleView(target.roles),
        after: roleView(nextRoles),
      });
      return (await this.staff.detail(tx, target.id))!;
    });
  }

  async setLinkedUser(actorId: string, rawId: string, dto: UpdateStaffLinkedUser, ip: string): Promise<StaffAccountDetail> {
    try {
      return await this.locked(actorId, rawId, { requireView: true }, async (tx, { actor, target, row }) => {
        // Linking the actor's own app account to someone else would let them act on it through that account
        if (dto.linkedUserId !== null && isSelfAction(actor, dto.linkedUserId)) throw new ForbiddenException();
        // A user another staff member holds now is refused before the UPDATE: two crossed swaps would otherwise each wait
        // on the other's unique-index entry (a deadlock). A free user claimed twice is still decided by 23505.
        if (dto.linkedUserId !== null && dto.linkedUserId !== row.linkedUserId && (await this.staff.linkedUserTaken(tx, dto.linkedUserId, target.id))) {
          throw new ConflictException('That app user is already linked to a staff member');
        }
        await this.staff.setLinkedUser(tx, target.id, dto.linkedUserId);
        await this.audit.append(tx, {
          ...this.entry(actorId, ip, 'staff.linked_user.update', target.id, dto.reason),
          before: { linkedUserId: row.linkedUserId },
          after: { linkedUserId: dto.linkedUserId },
        });
        return (await this.staff.detail(tx, target.id))!;
      });
    } catch (err) {
      // Raised after the transaction rolled back, so a refused write leaves no audit line either
      const code = pgErrorCode(err);
      if (code === PG_FOREIGN_KEY_VIOLATION) throw new BadRequestException('linkedUserId names no app user');
      if (code === PG_UNIQUE_VIOLATION) throw new ConflictException('That app user is already linked to a staff member');
      throw err;
    }
  }

  async revokeSession(actorId: string, rawId: string, rawSessionId: string, ip: string): Promise<void> {
    await this.locked(actorId, rawId, {}, async (tx, { target }) => {
      const session = await this.staff.revokeSession(tx, rawSessionId.toLowerCase(), target.id);
      if (!session) throw new NotFoundException('Session not found');
      await this.audit.append(tx, { ...this.entry(actorId, ip, 'staff.session.revoke', target.id), before: session, after: null });
    });
  }

  async revokeAllSessions(actorId: string, rawId: string, reason: string | undefined, ip: string): Promise<RevokeAllStaffSessionsResponse> {
    return this.locked(actorId, rawId, {}, async (tx, { target }) => {
      const revokedCount = await this.staff.revokeAllSessions(tx, target.id);
      await this.audit.append(tx, { ...this.entry(actorId, ip, 'staff.sessions.revoke_all', target.id, reason), after: { revokedCount } });
      return { revokedCount };
    });
  }

  // Level 1: the actor's and the target's accounts (plus every active super admin on a disable) in one statement.
  // Their role assignments can't change now. Level 2: every role either holds or the target is to get, shared.
  // Then the actor and the target as they are now.
  private locked<T>(
    actorId: string,
    rawId: string,
    opts: { superAdmins?: boolean; nextRoleIds?: readonly string[]; requireView?: boolean },
    write: (tx: EntityManager, locked: Locked) => Promise<T>,
  ): Promise<T> {
    const id = rawId.toLowerCase();
    const next = opts.nextRoleIds ?? [];
    return runIdempotentTx(this.db, async (tx) => {
      const users = await this.staff.lockUsers(tx, unique([actorId, id]), opts.superAdmins ?? false);
      // The account was disabled (or removed) while the request waited: the session it came with no longer counts
      if (users.find((u) => u.id === actorId)?.status !== 'active') throw new UnauthorizedException();
      const row = users.find((u) => u.id === id);
      if (!row) throw new NotFoundException('Staff member not found');
      const assigned = await this.staff.roleIdsOf(tx, unique([actorId, id]));
      const roleIdsOf = (who: string) => assigned.filter((a) => a.staffUserId === who).map((a) => a.roleId);
      const targetRoleIds = roleIdsOf(id);
      const lockedRoles = await this.roles.lock(tx, unique([...roleIdsOf(actorId), ...targetRoleIds, ...next]), 'SHARE');
      if (next.some((r) => !lockedRoles.some((l) => l.id === r))) throw new BadRequestException('roleIds names an unknown role');
      const actor = await this.roles.loadActor(tx, actorId);
      if (!actor) throw new UnauthorizedException();
      // A write that answers with the account reads it too: the live role decides, as StaffAuthGuard does (no flag bypass)
      if (opts.requireView && !actor.permissions.includes('staff.view')) throw new ForbiddenException();
      const roles = await this.staff.roles(tx, unique([...targetRoleIds, ...next]));
      const current = roles.filter((r) => targetRoleIds.includes(r.id));
      // Fail closed: the flag or the role alone still protects the account
      const target = { id, isSuperAdmin: row.isSuperAdminFlag || current.some((r) => r.slug === SUPER_ADMIN_ROLE_SLUG), roles: current };
      if (!canManageStaffAccount(actor, target)) throw new ForbiddenException();
      return write(tx, { actor, target, row, lockedIds: users.map((u) => u.id), nextRoles: roles.filter((r) => next.includes(r.id)) });
    });
  }

  private entry(actorId: string, ip: string, action: string, targetId: string, reason?: string) {
    return { staffUserId: actorId, action, permission: 'staff.manage' as const, targetType: 'staff_user', targetId, reason: reason ?? null, ip };
  }
}
