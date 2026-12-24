import type { AdminRideFlag, AdminRideFlagsPage } from '@lern/contracts';
import { Body, Controller, Get, HttpCode, HttpStatus, Ip, Param, Post, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, CurrentStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminRidesService } from './admin-rides.service';
import {
  AdminRideFlagDto,
  AdminRideFlagListQueryDto,
  AdminRideFlagsPageDto,
  ResolveRideFlagDto,
  RideFlagParamsDto,
} from './dto/admin-ride-flags.dto';

// Stuck-trip flags. Reading needs the resolve permission too: there is no view-only one. As on the ride page, the window
// and the caller's own rides are decided in the query.
@AdminRoute()
@Controller('admin/ride-flags')
export class AdminRideFlagsController {
  constructor(private readonly rides: AdminRidesService) {}

  @Get()
  @RequirePermission('rides.view', 'rides.flags.resolve')
  @ZodSerializerDto(AdminRideFlagsPageDto)
  list(@CurrentStaff() s: StaffSessionContext, @Query() query: AdminRideFlagListQueryDto): Promise<AdminRideFlagsPage> {
    return this.rides.flags(s, query);
  }

  @Get(':flagId')
  @RequirePermission('rides.view', 'rides.flags.resolve')
  @ZodSerializerDto(AdminRideFlagDto)
  detail(@CurrentStaff() s: StaffSessionContext, @Param() { flagId }: RideFlagParamsDto): Promise<AdminRideFlag> {
    return this.rides.flag(s, flagId);
  }

  @Post(':flagId/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rides.view', 'rides.flags.resolve')
  @Idempotent()
  @ZodSerializerDto(AdminRideFlagDto)
  resolve(
    @CurrentStaff() s: StaffSessionContext,
    @Param() { flagId }: RideFlagParamsDto,
    @Body() body: ResolveRideFlagDto,
    @Ip() ip: string,
  ): Promise<AdminRideFlag> {
    return this.rides.resolveFlag(s, flagId, body.reason, ip);
  }
}
