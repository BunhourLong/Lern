import type { AdminRideDetail, AdminRideTripPoints } from '@lern/contracts';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { LocationService } from '../location/location.service';
import { RidesService } from '../rides/rides.service';
import { AdminAuditRepository } from './admin-audit.repository';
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

  private window(actor: StaffActor): number | null {
    const window = rideWindowDaysForStaff(actor);
    if (!window.allowed) throw new ForbiddenException();
    return window.maxAgeDays;
  }
}
