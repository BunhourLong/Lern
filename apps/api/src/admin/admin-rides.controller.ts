import { type AdminRideDetail, adminRideDetailSchema, type AdminRideTripPoints, adminRideTripPointsSchema } from '@lern/contracts';
import { Controller, Get, Ip, Param, ParseUUIDPipe } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { AdminRoute, CurrentStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminRidesService } from './admin-rides.service';

// One ride by id. The window and the caller's own rides are decided in the query, so there is no self rule here.
// Coordinates come only from trip-points.
@AdminRoute()
@Controller('admin/rides')
export class AdminRidesController {
  constructor(private readonly rides: AdminRidesService) {}

  @Get(':rideId')
  @RequirePermission('rides.view')
  @ZodSerializerDto(adminRideDetailSchema)
  detail(@CurrentStaff() s: StaffSessionContext, @Param('rideId', ParseUUIDPipe) rideId: string): Promise<AdminRideDetail> {
    return this.rides.detail(s, rideId.toLowerCase());
  }

  @Get(':rideId/trip-points')
  @RequirePermission('rides.view', 'rides.trip_points.view')
  @ZodSerializerDto(adminRideTripPointsSchema)
  tripPoints(
    @CurrentStaff() s: StaffSessionContext,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Ip() ip: string,
  ): Promise<AdminRideTripPoints> {
    return this.rides.tripPoints(s, rideId.toLowerCase(), ip);
  }
}
