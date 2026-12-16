import type { AdminDriverVerificationDetail, AdminDriverVerificationListPage } from '@lern/contracts';
import { Body, Controller, Get, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, CurrentStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminDriverVerificationsService } from './admin-driver-verifications.service';
import {
  AdminDriverVerificationDetailDto,
  AdminDriverVerificationListPageDto,
  AdminDriverVerificationListQueryDto,
  ApproveDriverVerificationDto,
  RefuseDriverVerificationDto,
} from './dto/admin-driver-verifications.dto';

// Driver verification review, all under drivers.verify. The service re-checks it, and refuses the staff member's own
// driver account, inside the decision's transaction (the route param is the attempt, not the driver). The ip is the
// socket peer (see StaffAuthController).
@AdminRoute()
@Controller('admin/driver-verifications')
export class AdminDriverVerificationsController {
  constructor(private readonly verifications: AdminDriverVerificationsService) {}

  @Get()
  @RequirePermission('drivers.verify')
  @ZodSerializerDto(AdminDriverVerificationListPageDto)
  list(@Query() query: AdminDriverVerificationListQueryDto): Promise<AdminDriverVerificationListPage> {
    return this.verifications.list(query);
  }

  @Get(':id')
  @RequirePermission('drivers.verify')
  @ZodSerializerDto(AdminDriverVerificationDetailDto)
  get(@Param('id', ParseUUIDPipe) id: string): Promise<AdminDriverVerificationDetail> {
    return this.verifications.get(id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drivers.verify')
  @Idempotent()
  @ZodSerializerDto(AdminDriverVerificationDetailDto)
  approve(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ApproveDriverVerificationDto,
    @Ip() ip: string,
  ): Promise<AdminDriverVerificationDetail> {
    return this.verifications.approve(s.staffUserId, id, body.reason, ip);
  }

  @Post(':id/refuse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drivers.verify')
  @Idempotent()
  @ZodSerializerDto(AdminDriverVerificationDetailDto)
  refuse(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RefuseDriverVerificationDto,
    @Ip() ip: string,
  ): Promise<AdminDriverVerificationDetail> {
    return this.verifications.refuse(s.staffUserId, id, body.reason, ip);
  }
}
