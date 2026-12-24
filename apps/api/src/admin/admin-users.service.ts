import type {
  AdminDriverVerificationListQuery,
  AdminPermission,
  AdminUserDetail,
  AdminUserNote,
  AdminUserNotesPage,
  AdminUserPhone,
  AdminUserRatingsPage,
  AdminUserRidesPage,
  AdminUserSearchResult,
} from '@lern/contracts';
import { ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Redis } from 'ioredis';
import { DataSource, type EntityManager } from 'typeorm';
import { SessionsService } from '../auth/sessions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OutboxService } from '../outbox/outbox.service';
import { RidesService } from '../rides/rides.service';
import { claimStaffNoContent, runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from '../shared/pagination/cursor';
import { consume } from '../shared/redis/rate-limit';
import type { StaffUserView } from '../users/users.repository';
import { UsersService } from '../users/users.service';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { AdminUsersRepository } from './admin-users.repository';
import { isSelfAction, maskPhone, rideWindowDaysForStaff, type StaffActor } from './domain/attribute-rules';

// App users as staff see them. The full phone leaves this service only through revealPhone.
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly db: DataSource,
    private readonly roles: AdminRolesRepository,
    private readonly sessions: SessionsService,
    private readonly audit: AdminAuditRepository,
    private readonly outbox: OutboxService,
    private readonly users: UsersService,
    private readonly notifications: NotificationsService,
    private readonly userNotes: AdminUsersRepository,
    private readonly redis: Redis,
    private readonly rideHistory: RidesService,
  ) {}

  async search(actor: StaffActor, phone: string): Promise<AdminUserSearchResult> {
    // Counted before the lookup: trying every hidden digit in an exact-phone search would undo the mask
    const retryAfter = await consume(this.redis, `rl:admin:user-search:${actor.staffUserId}`, 60, 60 * 60);
    if (retryAfter) {
      throw new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message: 'Too many searches', retryAfter }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const user = await this.users.findForStaff({ phone });
    // The caller's own linked account reads as no match
    return { user: user && !isSelfAction(actor, user.userId) ? await this.masked(user) : null };
  }

  async detail(userId: string): Promise<AdminUserDetail> {
    return this.masked(await this.existing(userId));
  }

  // The person's rides and ratings as the rider; what they did as a driver is on the driver page
  async rides(actor: StaffActor, userId: string, query: AdminDriverVerificationListQuery): Promise<AdminUserRidesPage> {
    const window = rideWindowDaysForStaff(actor);
    if (!window.allowed) throw new ForbiddenException();
    await this.existing(userId);
    return this.rideHistory.staffRides(userId, 'rider', query, window.maxAgeDays);
  }

  async ratings(userId: string, query: AdminDriverVerificationListQuery): Promise<AdminUserRatingsPage> {
    await this.existing(userId);
    return this.rideHistory.staffRatings(userId, 'rider', query);
  }

  revealPhone(actorId: string, userId: string, reason: string, ip: string): Promise<AdminUserPhone> {
    const permission = 'users.phone.reveal';
    return runIdempotentTx(this.db, async (tx) => {
      await this.authorize(tx, actorId, permission, userId);
      const { phone } = await this.existing(userId, tx);
      await this.audit.append(tx, { staffUserId: actorId, action: 'user.phone_reveal', permission, targetType: 'user', targetId: userId, reason, ip });
      return { phone };
    });
  }

  async notes(userId: string, query: AdminDriverVerificationListQuery): Promise<AdminUserNotesPage> {
    await this.existing(userId);
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    // One row past the page says whether there is a next page
    const rows = await this.userNotes.notes(this.db.manager, userId, after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  addNote(actorId: string, userId: string, body: string, ip: string): Promise<AdminUserNote> {
    const permission = 'users.note';
    return runIdempotentTx(this.db, async (tx) => {
      await this.authorize(tx, actorId, permission, userId);
      await this.existing(userId, tx);
      const note = await this.userNotes.insertNote(tx, userId, actorId, body);
      // The id only: audit.view must not become a way to read notes
      await this.audit.append(tx, {
        staffUserId: actorId, action: 'user.note', permission, targetType: 'user', targetId: userId, ip,
        after: { noteId: note.id },
      });
      return note;
    });
  }

  async forceLogout(actorId: string, userId: string, key: string, reason: string | undefined, ip: string): Promise<void> {
    const permission = 'users.force_logout';
    const action = 'user.force_logout';
    await this.db.transaction(async (tx) => {
      await this.authorize(tx, actorId, permission, userId);
      if (!(await claimStaffNoContent(tx, actorId, key, [action, userId, reason]))) return;

      const sessions = await this.sessions.revokeAll(tx, userId);
      await this.audit.append(tx, {
        staffUserId: actorId, action, permission, targetType: 'user', targetId: userId, reason, ip,
        before: { sessions }, after: { sessions: 0 },
      });
    });
    this.outbox.kick();
  }

  // The staff part of a write, under the staff and role locks: what the guard saw may have changed while it waited.
  // Nobody acts on their own linked account.
  private async authorize(tx: EntityManager, actorId: string, permission: AdminPermission, userId: string): Promise<void> {
    const roleIds = await this.roles.lockActor(tx, actorId);
    if (!roleIds) throw new UnauthorizedException();
    await this.roles.lock(tx, roleIds, 'SHARE');
    const actor = await this.roles.loadActor(tx, actorId);
    if (!actor?.permissions.includes(permission) || isSelfAction(actor, userId)) throw new ForbiddenException();
  }

  private async existing(userId: string, tx?: EntityManager): Promise<StaffUserView> {
    const user = await this.users.findForStaff({ id: userId }, tx);
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  private async masked({ userId, phone, roles, createdAt }: StaffUserView): Promise<AdminUserDetail> {
    const devices = await this.notifications.devices(userId);
    return {
      userId,
      maskedPhone: maskPhone(phone),
      roles,
      createdAt: createdAt.toISOString(),
      devices: devices.map((d) => ({ ...d, updatedAt: d.updatedAt.toISOString() })),
    };
  }
}
