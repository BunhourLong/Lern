import type { AcceptStaffInvite, AdminInviteListPage, AdminInviteListQuery, CreateStaffInvite, StaffInviteCreated, StaffInviteItem } from '@lern/contracts';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { DataSource, type EntityManager } from 'typeorm';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../shared/database/pg-error';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from '../shared/pagination/cursor';
import { consume } from '../shared/redis/rate-limit';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminInvitesRepository } from './admin-invites.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { canInviteRole } from './domain/attribute-rules';
import { hashPassword } from './domain/password';
import { hashSessionToken } from './staff-auth.service';

const unique = (ids: readonly string[]) => [...new Set(ids)];
// One answer for every unusable token (unknown, accepted, revoked, expired, inviter lost authority)
const gone = () => new GoneException('Invite is invalid or expired');

// Staff invites. Every write takes its locks in one order: L1 the actor's staff_users row (on accept, the inviter's),
// shared; L2 staff_roles rows in id order, shared (their roles and the invite's role, so no delegation changes under
// it); then the actor as it is now and canInviteRole; L3 the staff_invites row(s), for update; then the invite's state
// in a later statement. Each write's audit line goes in the same transaction.
@Injectable()
export class AdminInvitesService {
  constructor(
    private readonly db: DataSource,
    private readonly invites: AdminInvitesRepository,
    private readonly roles: AdminRolesRepository,
    private readonly audit: AdminAuditRepository,
    private readonly redis: Redis,
  ) {}

  async list(query: AdminInviteListQuery): Promise<AdminInviteListPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    // One row past the page says whether there is a next page
    const rows = await this.invites.list(this.db, query, after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  async create(actorId: string, dto: CreateStaffInvite, ip: string): Promise<StaffInviteCreated> {
    try {
      return await this.db.transaction(async (tx) => {
        const actorRoleIds = await this.roles.lockActor(tx, actorId);
        if (!actorRoleIds) throw new UnauthorizedException();
        const locked = await this.roles.lock(tx, unique([...actorRoleIds, dto.roleId]), 'SHARE');
        if (!locked.some((r) => r.id === dto.roleId)) throw new BadRequestException('roleId names an unknown role');
        await this.authorize(tx, actorId, dto.roleId);
        const open = await this.invites.lockOpen(tx, dto.email);
        if (open.some((i) => !i.expired)) throw new ConflictException('An open invite for this email already exists');
        // An expired invite still holds the email (the open-invite index ignores expiry): this one replaces it
        const replacedInviteId = open[0]?.id;
        if (replacedInviteId) await this.invites.close(tx, replacedInviteId, 'revoked');
        const token = randomBytes(32).toString('base64url');
        const id = await this.invites.insert(tx, { ...dto, invitedBy: actorId }, hashSessionToken(token), dto.ttlHours);
        // After the insert, in its own statement: once this invite holds the email no accept can create its account, and
        // one that did before (another invite, created and accepted while this request sat here) is seen now
        if (await this.invites.staffEmailTaken(tx, dto.email)) throw new ConflictException('A staff member with this email already exists');
        const item = (await this.invites.item(tx, id))!;
        await this.audit.append(tx, { ...this.entry(actorId, ip, 'staff.invite.create', id), after: replacedInviteId ? { ...item, replacedInviteId } : item });
        return { ...item, token };
      });
    } catch (err) {
      // Raised after the transaction rolled back: two creates for a free email, the second loses on the open-invite index
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) throw new ConflictException('An open invite for this email already exists');
      throw err;
    }
  }

  // Anyone who may invite into the invite's role may revoke it, not only its inviter. An expired one too: it still
  // holds its email.
  async revoke(actorId: string, rawId: string, reason: string | undefined, ip: string): Promise<StaffInviteItem> {
    const id = rawId.toLowerCase();
    return runIdempotentTx(this.db, async (tx) => {
      const actorRoleIds = await this.roles.lockActor(tx, actorId);
      if (!actorRoleIds) throw new UnauthorizedException();
      const roleId = await this.invites.roleIdOf(tx, id);
      if (!roleId) throw new NotFoundException('Invite not found');
      await this.roles.lock(tx, unique([...actorRoleIds, roleId]), 'SHARE');
      await this.authorize(tx, actorId, roleId);
      await this.invites.lock(tx, id);
      const before = (await this.invites.item(tx, id))!;
      if (before.status === 'accepted' || before.status === 'revoked') throw new ConflictException(`Invite is already ${before.status}`);
      await this.invites.close(tx, id, 'revoked');
      const after = (await this.invites.item(tx, id))!;
      await this.audit.append(tx, { ...this.entry(actorId, ip, 'staff.invite.revoke', id), reason: reason ?? null, before, after });
      return after;
    });
  }

  // Public: the token is the credential. No session comes of it: the invitee signs in, and passes MFA, like anyone.
  async accept({ token, password }: AcceptStaffInvite, ip: string): Promise<void> {
    // Before the database and scrypt, so a flood costs neither
    const retryAfter = await consume(this.redis, `rl:admin:invite-accept:ip:${ip}`, 20, 15 * 60);
    if (retryAfter) {
      throw new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message: 'Too many attempts', retryAfter }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const invite = await this.invites.findByTokenHash(this.db.manager, hashSessionToken(token));
    if (!invite) throw gone(); // garbage costs no scrypt
    // Outside the transaction: scrypt would hold the locks for its whole run
    const passwordHash = await hashPassword(password);
    try {
      await this.db.transaction(async (tx) => {
        // The inviter's authority is checked as it is now: disabled, or the delegation gone, voids their open invites
        const inviterRoleIds = await this.roles.lockActor(tx, invite.invitedBy);
        if (!inviterRoleIds) throw gone();
        await this.roles.lock(tx, unique([...inviterRoleIds, invite.roleId]), 'SHARE');
        if (!(await this.mayInvite(tx, invite.invitedBy, invite.roleId))) throw gone();
        await this.invites.lock(tx, invite.id);
        if ((await this.invites.item(tx, invite.id))!.status !== 'open') throw gone();
        const staffUserId = await this.invites.createStaff(tx, invite, passwordHash);
        await this.invites.close(tx, invite.id, 'accepted');
        await this.audit.append(tx, {
          ...this.entry(staffUserId, ip, 'staff.invite.accept', invite.id),
          after: { staffUserId, roleId: invite.roleId, invitedBy: invite.invitedBy },
        });
      });
    } catch (err) {
      if (err instanceof HttpException) throw err;
      // Raised after the transaction rolled back: the email got an account some other way since the invite went out
      const code = pgErrorCode(err);
      if (code === PG_UNIQUE_VIOLATION) throw new ConflictException('A staff member with this email already exists');
      // The driver's error carries the query parameters, password hash included, so it never travels on as a `cause`
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Could not accept the invite (SQLSTATE ${code ?? 'none'})`);
    }
  }

  // After the level 2 lock, the actor as it is now: undefined when their account is gone or disabled
  private async mayInvite(tx: EntityManager, actorId: string, roleId: string): Promise<boolean | undefined> {
    const actor = await this.roles.loadActor(tx, actorId);
    if (!actor) return undefined;
    const [role] = await this.roles.details(tx, roleId);
    return canInviteRole(actor, role);
  }

  private async authorize(tx: EntityManager, actorId: string, roleId: string): Promise<void> {
    const may = await this.mayInvite(tx, actorId, roleId);
    if (may === undefined) throw new UnauthorizedException(); // disabled while the request waited
    if (!may) throw new ForbiddenException();
  }

  private entry(staffUserId: string, ip: string, action: string, targetId: string) {
    return { staffUserId, action, permission: 'staff.invite' as const, targetType: 'staff_invite', targetId, ip };
  }
}
