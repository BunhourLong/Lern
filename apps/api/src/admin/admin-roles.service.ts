import type { CreateStaffRole, StaffRoleDetail, UpdateStaffRole } from '@lern/contracts';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { PG_FOREIGN_KEY_VIOLATION, PG_RESTRICT_VIOLATION, PG_UNIQUE_VIOLATION, pgErrorCode } from '../shared/database/pg-error';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository, type StaffRoleSnapshot } from './admin-roles.repository';
import { canManageRole, type StaffActor } from './domain/attribute-rules';

const unique = (ids: readonly string[]) => [...new Set(ids)];
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

// Raised after the transaction rolled back, so a refused write leaves no audit line either
function conflict(err: unknown): unknown {
  const code = pgErrorCode(err);
  if (code === PG_UNIQUE_VIOLATION) return new ConflictException('A role with this slug already exists');
  if (code === PG_FOREIGN_KEY_VIOLATION || code === PG_RESTRICT_VIOLATION) return new ConflictException('The role is held by staff or named by an invite');
  return err;
}

// Assigners must exist (locked) and not be super_admin: it already invites everywhere, and the schema's trigger
// guards only the role_id side
function checkAssigners(ids: readonly string[], locked: { id: string; isSystem: boolean }[]): void {
  const found = new Map(locked.map((r) => [r.id, r.isSystem]));
  if (ids.some((id) => found.get(id) !== false)) throw new BadRequestException('assignableByRoleIds names an unknown or system role');
}

// Role writes. Each one takes its locks in the repository's order, then checks canManageRole against the actor and the
// role as reloaded after those locks (the guard's copy may be stale by then), and writes its audit line in the same
// transaction.
@Injectable()
export class AdminRolesService {
  constructor(
    private readonly db: DataSource,
    private readonly roles: AdminRolesRepository,
    private readonly audit: AdminAuditRepository,
  ) {}

  async list(): Promise<StaffRoleDetail[]> {
    return this.roles.details(this.db.manager, null);
  }

  async get(id: string): Promise<StaffRoleDetail> {
    const [role] = await this.roles.details(this.db.manager, id);
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  async create(staffUserId: string, dto: CreateStaffRole, ip: string): Promise<StaffRoleDetail> {
    try {
      return await runIdempotentTx(this.db, async (tx) => {
        const actorRoleIds = await this.lockActor(tx, staffUserId);
        // Neither the actor's roles nor an assigner change or go before this commits. Assigners gain an outbound delegation
        // (invitableRoleIds), so they are locked for update: a staff write holding them shared (AdminStaffService) then
        // reads them all before or all after this one, never half. Same level 2 statement, so the lock order holds.
        const mode = dto.assignableByRoleIds.length > 0 ? 'UPDATE' : 'SHARE';
        const locked = await this.roles.lock(tx, unique([...actorRoleIds, ...dto.assignableByRoleIds]), mode);
        const actor = await this.loadActor(tx, staffUserId);
        if (!canManageRole(actor, null, dto.permissions, dto.slug, dto.assignableByRoleIds.length > 0)) throw new ForbiddenException();
        checkAssigners(dto.assignableByRoleIds, locked);
        const id = await this.roles.insert(tx, dto);
        await this.roles.setPermissions(tx, id, dto.permissions);
        await this.roles.setAssignableBy(tx, id, dto.assignableByRoleIds);
        return this.audited(tx, staffUserId, ip, 'role.create', dto.reason, id, null);
      });
    } catch (err) {
      throw conflict(err);
    }
  }

  async update(staffUserId: string, rawId: string, dto: UpdateStaffRole, ip: string): Promise<StaffRoleDetail> {
    const id = rawId.toLowerCase();
    const next = dto.assignableByRoleIds;
    try {
      return await runIdempotentTx(this.db, async (tx) => {
        const actorRoleIds = await this.lockActor(tx, staffUserId);
        // The actor's roles, the target and its new assigners in one locking statement (see AdminRolesRepository.lock)
        const locked = await this.roles.lock(tx, unique([...actorRoleIds, id, ...(next ?? [])]), 'UPDATE');
        if (!locked.some((r) => r.id === id)) throw new NotFoundException('Role not found');
        await this.roles.lockDelegations(tx, id, unique([id, ...actorRoleIds]));
        const actor = await this.loadActor(tx, staffUserId);
        if (next) checkAssigners(next, locked);
        const before = (await this.roles.snapshot(tx, id))!;
        const assignableByChanged = next !== undefined && !sameSet(next, before.assignableByRoleIds);
        if (!canManageRole(actor, before, dto.permissions ?? before.permissions, dto.slug ?? before.slug, assignableByChanged)) {
          throw new ForbiddenException();
        }
        // A slug another role holds now is refused before the UPDATE: two renames swapping slugs would otherwise each
        // wait on the other's unique-index entry (a deadlock). A free slug claimed twice is still decided by 23505.
        // After canManageRole, so a refused caller learns nothing about which slugs exist.
        if (dto.slug !== undefined && dto.slug !== before.slug && (await this.roles.slugTaken(tx, dto.slug, id))) {
          throw new ConflictException('A role with this slug already exists');
        }
        await this.roles.update(tx, id, dto);
        if (dto.permissions) await this.roles.setPermissions(tx, id, dto.permissions);
        if (next) await this.roles.setAssignableBy(tx, id, next);
        return this.audited(tx, staffUserId, ip, 'role.update', dto.reason, id, before);
      });
    } catch (err) {
      throw conflict(err);
    }
  }

  async delete(staffUserId: string, rawId: string, reason: string, ip: string): Promise<void> {
    const id = rawId.toLowerCase();
    try {
      await runIdempotentTx(this.db, async (tx) => {
        const actorRoleIds = await this.lockActor(tx, staffUserId);
        const locked = await this.roles.lock(tx, unique([...actorRoleIds, id]), 'UPDATE');
        if (!locked.some((r) => r.id === id)) throw new NotFoundException('Role not found');
        await this.roles.lockDelegations(tx, id, unique([id, ...actorRoleIds]));
        const actor = await this.loadActor(tx, staffUserId);
        const before = (await this.roles.snapshot(tx, id))!;
        // The cascade would wipe who may invite into it, which is the super admin's to change
        if (!canManageRole(actor, before, [], null, before.assignableByRoleIds.length > 0)) throw new ForbiddenException();
        await this.roles.delete(tx, id); // 23001 (RESTRICT) while staff hold it or an invite names it
        await this.audit.append(tx, { ...this.entry(staffUserId, ip, 'role.delete', reason, id), before, after: null });
      });
    } catch (err) {
      throw conflict(err);
    }
  }

  // The account was disabled (or removed) while the request waited: the session it came with no longer counts
  private async lockActor(tx: EntityManager, staffUserId: string): Promise<string[]> {
    const roleIds = await this.roles.lockActor(tx, staffUserId);
    if (!roleIds) throw new UnauthorizedException();
    return roleIds;
  }

  private async loadActor(tx: EntityManager, staffUserId: string): Promise<StaffActor> {
    const actor = await this.roles.loadActor(tx, staffUserId);
    if (!actor) throw new UnauthorizedException();
    return actor;
  }

  private entry(staffUserId: string, ip: string, action: string, reason: string, id: string) {
    return { staffUserId, action, permission: 'roles.manage' as const, targetType: 'staff_role', targetId: id, reason, ip };
  }

  private async audited(
    tx: EntityManager,
    staffUserId: string,
    ip: string,
    action: string,
    reason: string,
    id: string,
    before: StaffRoleSnapshot | null,
  ): Promise<StaffRoleDetail> {
    const after = await this.roles.snapshot(tx, id);
    await this.audit.append(tx, { ...this.entry(staffUserId, ip, action, reason, id), before, after });
    return (await this.roles.details(tx, id))[0];
  }
}
