import { type AdminRideDispute, type AdminRideDisputesPage, IDEMPOTENCY_KEY_HEADER } from '@lern/contracts';
import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpStatus, Ip, Param, Post, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, CurrentStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminRidesService } from './admin-rides.service';
import {
  AdminRideDisputeDto,
  AdminRideDisputeListQueryDto,
  AdminRideDisputesPageDto,
  OpenRideDisputeDto,
  ResolveRideDisputeDto,
  RideDisputeParamsDto,
} from './dto/admin-ride-disputes.dto';

// Ride disputes. Writing needs the view permissions too: both writes answer with the dispute's text. As on the ride page,
// the window and the caller's own rides are decided in the query.
@AdminRoute()
@Controller('admin/ride-disputes')
export class AdminRideDisputesController {
  constructor(private readonly rides: AdminRidesService) {}

  @Get()
  @RequirePermission('rides.view', 'disputes.view')
  @ZodSerializerDto(AdminRideDisputesPageDto)
  list(@CurrentStaff() s: StaffSessionContext, @Query() query: AdminRideDisputeListQueryDto): Promise<AdminRideDisputesPage> {
    return this.rides.disputes(s, query);
  }

  @Get(':disputeId')
  @RequirePermission('rides.view', 'disputes.view')
  @ZodSerializerDto(AdminRideDisputeDto)
  detail(@CurrentStaff() s: StaffSessionContext, @Param() { disputeId }: RideDisputeParamsDto): Promise<AdminRideDispute> {
    return this.rides.dispute(s, disputeId);
  }

  // The key is required: nothing else would stop a retry from opening a second dispute
  @Post()
  @RequirePermission('rides.view', 'disputes.view', 'disputes.resolve')
  @Idempotent()
  @ZodSerializerDto(AdminRideDisputeDto)
  open(
    @CurrentStaff() s: StaffSessionContext,
    @Headers(IDEMPOTENCY_KEY_HEADER) key: string | undefined,
    @Body() body: OpenRideDisputeDto,
    @Ip() ip: string,
  ): Promise<AdminRideDispute> {
    if (!key) throw new BadRequestException('Idempotency-Key must be a UUID');
    return this.rides.openDispute(s, body, ip);
  }

  @Post(':disputeId/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rides.view', 'disputes.view', 'disputes.resolve')
  @Idempotent()
  @ZodSerializerDto(AdminRideDisputeDto)
  resolve(
    @CurrentStaff() s: StaffSessionContext,
    @Param() { disputeId }: RideDisputeParamsDto,
    @Body() body: ResolveRideDisputeDto,
    @Ip() ip: string,
  ): Promise<AdminRideDispute> {
    return this.rides.resolveDispute(s, disputeId, body.reason, ip);
  }
}
