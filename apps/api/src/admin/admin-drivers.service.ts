import type {
  AdminDriverBalance,
  AdminDriverDetail,
  AdminDriverRatingsPage,
  AdminDriverRidesPage,
  AdminDriverState,
  AdminDriverVerificationHistoryPage,
  AdminDriverVerificationListQuery,
  AdminPermission,
  DriverVerification,
} from '@lern/contracts';
import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DriversService } from '../drivers/drivers.service';
import { MatchingService } from '../matching/matching.service';
import { OutboxService } from '../outbox/outbox.service';
import { RidesService } from '../rides/rides.service';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from '../shared/pagination/cursor';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { isSelfAction, rideWindowDaysForStaff, type StaffActor } from './domain/attribute-rules';

// Staff moves of a driver's verification. Banned is final: no move starts from it.
const MOVES = {
  suspend: { permission: 'drivers.suspend', from: ['verified'], to: 'suspended' },
  unsuspend: { permission: 'drivers.unsuspend', from: ['suspended'], to: 'verified' },
  ban: { permission: 'drivers.ban', from: ['pending', 'verified', 'suspended'], to: 'banned' },
} as const satisfies Record<string, { permission: AdminPermission; from: readonly DriverVerification[]; to: DriverVerification }>;
type AdminDriverMove = keyof typeof MOVES;

// Moves of a driver's verification, and read-only views of one driver.
// Lock order of a move: staff account → roles → ride → driver → offer. Audit and all state changes commit together.
@Injectable()
export class AdminDriversService {
  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversService,
    private readonly matching: MatchingService,
    private readonly roles: AdminRolesRepository,
    private readonly audit: AdminAuditRepository,
    private readonly outbox: OutboxService,
    private readonly rideHistory: RidesService,
  ) {}

  // The reads: StaffAuthGuard already checked the permissions and refused the caller's own driver account. An unknown
  // user and a user who doesn't drive read the same.
  async detail(userId: string): Promise<AdminDriverDetail> {
    const detail = await this.drivers.adminDetail(userId.toLowerCase());
    if (!detail) throw new NotFoundException('Driver not found');
    return detail;
  }

  async verifications(rawUserId: string, query: AdminDriverVerificationListQuery): Promise<AdminDriverVerificationHistoryPage> {
    const userId = await this.driverId(rawUserId);
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    // One row past the page says whether there is a next page
    const rows = await this.drivers.verificationHistory(userId, after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  async rides(actor: StaffActor, rawUserId: string, query: AdminDriverVerificationListQuery): Promise<AdminDriverRidesPage> {
    const window = rideWindowDaysForStaff(actor);
    if (!window.allowed) throw new ForbiddenException();
    return this.rideHistory.staffRides(await this.driverId(rawUserId), 'driver', query, window.maxAgeDays);
  }

  async ratings(rawUserId: string, query: AdminDriverVerificationListQuery): Promise<AdminDriverRatingsPage> {
    return this.rideHistory.staffRatings(await this.driverId(rawUserId), 'driver', query);
  }

  async balance(rawUserId: string): Promise<AdminDriverBalance> {
    return this.drivers.balance(await this.driverId(rawUserId));
  }

  private async driverId(rawUserId: string): Promise<string> {
    const userId = rawUserId.toLowerCase();
    if (!(await this.drivers.verification(userId))) throw new NotFoundException('Driver not found');
    return userId;
  }

  async move(actorId: string, rawUserId: string, step: AdminDriverMove, reason: string | undefined, ip: string): Promise<AdminDriverState> {
    const userId = rawUserId.toLowerCase();
    const { permission, from, to } = MOVES[step];
    let redispatch: string | undefined;
    return runIdempotentTx(this.db, async (tx) => {
      const roleIds = await this.roles.lockActor(tx, actorId);
      if (!roleIds) throw new UnauthorizedException(); // disabled while the request waited
      await this.roles.lock(tx, roleIds, 'SHARE');
      // The live role decides, as StaffAuthGuard does: one revoked while the request waited counts
      const actor = await this.roles.loadActor(tx, actorId);
      if (!actor) throw new UnauthorizedException();
      if (!actor.permissions.includes(permission)) throw new ForbiddenException();
      // An unknown user and a user who doesn't drive read the same
      if (!(await this.drivers.verification(userId, tx))) throw new NotFoundException('Driver not found');
      // Nobody moves their own driver account, super admin included
      if (isSelfAction(actor, userId)) throw new ForbiddenException();
      const ride = step === 'unsuspend' ? undefined : await this.matching.lockDriverRide(tx, userId);
      const moved = await this.drivers.moveVerification(tx, userId, from, to);
      redispatch = step === 'unsuspend' ? undefined : await this.matching.cancelDriverWork(tx, userId, actorId, moved.before, ride);
      await this.audit.append(tx, {
        staffUserId: actorId,
        action: `driver.${step}`,
        permission,
        targetType: 'driver',
        targetId: userId,
        reason: reason ?? null,
        ip,
        before: moved.before,
        after: moved.after,
      });
      return moved.after;
    }, {
      afterCommit: () => {
        this.outbox.kick();
        if (redispatch) this.matching.redispatch(redispatch);
      },
    });
  }
}
