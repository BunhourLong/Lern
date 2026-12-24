import type { AdminRideDetail, AdminRideFlag, AdminRideFlagListQuery, AdminRideFlagsPage, AdminRideTripPoints } from '@lern/contracts';
import { ConflictException, ForbiddenException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { LocationService } from '../location/location.service';
import { RidesService } from '../rides/rides.service';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { rideWindowDaysForStaff, type StaffActor } from './domain/attribute-rules';

// 5.5 h at one point per 10 s; the stuck-trip flag is at 2 h.
// shortcut: a longer trip loses its tail (truncated says so); add a cursor if staff need the rest
const TRIP_POINT_LIMIT = 2000;

@Injectable()
export class AdminRidesService {
  constructor(
    private readonly db: DataSource,
    private readonly rides: RidesService,
    private readonly location: LocationService,
    private readonly audit: AdminAuditRepository,
    private readonly roles: AdminRolesRepository,
  ) {}

  detail(actor: StaffActor, rideId: string): Promise<AdminRideDetail> {
    return this.rides.staffDetail(rideId, actor.linkedUserId, this.window(actor));
  }

  async tripPoints(actor: StaffActor, rideId: string, ip: string): Promise<AdminRideTripPoints> {
    // The visibility check comes first: no point is read for a ride the caller may not open
    const places = await this.rides.staffPlaces(rideId, actor.linkedUserId, this.window(actor));
    // One point past the limit says whether some were left out
    const rows = await this.location.tripPoints(rideId, TRIP_POINT_LIMIT + 1);
    // Location history is the most sensitive read: logged before it is answered, and not answered if the line fails
    await this.db.transaction((tx) =>
      this.audit.append(tx, {
        staffUserId: actor.staffUserId,
        action: 'ride.trip_points_view',
        permission: 'rides.trip_points.view',
        targetType: 'ride',
        targetId: rideId,
        ip,
      }),
    );
    return { ...places, points: rows.slice(0, TRIP_POINT_LIMIT), truncated: rows.length > TRIP_POINT_LIMIT };
  }

  flags(actor: StaffActor, query: AdminRideFlagListQuery): Promise<AdminRideFlagsPage> {
    return this.rides.staffFlags(query, actor.linkedUserId, this.window(actor));
  }

  flag(actor: StaffActor, flagId: string): Promise<AdminRideFlag> {
    return this.rides.staffFlag(flagId, actor.linkedUserId, this.window(actor));
  }

  // Lock order: idempotency key, staff account, roles, flag
  async resolveFlag(actor: StaffActor, flagId: string, reason: string, ip: string): Promise<AdminRideFlag> {
    const permission = 'rides.flags.resolve';
    // Before the key: a replay skips the transaction, and the caller may no longer see this ride
    await this.flag(actor, flagId);
    return runIdempotentTx(this.db, async (tx) => {
      const roleIds = await this.roles.lockActor(tx, actor.staffUserId);
      if (!roleIds) throw new UnauthorizedException();
      await this.roles.lock(tx, roleIds, 'SHARE');
      // The live actor decides, permissions, window and linked account: any may have changed while the request waited
      const live = await this.roles.loadActor(tx, actor.staffUserId);
      if (!live?.permissions.includes(permission)) throw new ForbiddenException();
      const window = this.window(live); // 403 without rides.view
      const resolved = await this.rides.resolveStaffFlag(tx, flagId, live.staffUserId, reason, live.linkedUserId, window);
      // Read after the write: a flag the caller can't see is a 404 before it can be a 409
      const flag = await this.rides.staffFlag(flagId, live.linkedUserId, window, tx);
      if (!resolved) {
        throw new ConflictException({ statusCode: HttpStatus.CONFLICT, code: 'FLAG_ALREADY_RESOLVED', message: 'Flag already resolved' });
      }
      await this.audit.append(tx, {
        staffUserId: live.staffUserId, action: 'ride.flag_resolve', permission, targetType: 'ride', targetId: flag.rideId, reason, ip,
        after: { flagId, flag: flag.reason },
      });
      return flag;
    });
  }

  private window(actor: StaffActor): number | null {
    const window = rideWindowDaysForStaff(actor);
    if (!window.allowed) throw new ForbiddenException();
    return window.maxAgeDays;
  }
}
