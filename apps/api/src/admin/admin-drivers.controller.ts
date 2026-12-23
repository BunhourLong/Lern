import {
  type AdminDriverBalance,
  adminDriverBalanceSchema,
  type AdminDriverDetail,
  adminDriverDetailSchema,
  type AdminDriverRatingsPage,
  adminDriverRatingsPageSchema,
  type AdminDriverRidesPage,
  adminDriverRidesPageSchema,
  type AdminDriverState,
  type AdminDriverVerificationHistoryPage,
  adminDriverVerificationHistoryPageSchema,
} from '@lern/contracts';
import { Body, Controller, Get, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, AdminRule, CurrentStaff, noSelfUser, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminDriversService } from './admin-drivers.service';
import { AdminDriverVerificationListQueryDto } from './dto/admin-driver-verifications.dto';
import { AdminDriverNoteDto, AdminDriverStateDto, BanDriverDto } from './dto/admin-drivers.dto';

// One driver by user id. Suspend, unsuspend and ban each have their own permission; the service re-checks it, and refuses
// the staff member's own driver account, inside the move's transaction. The ip is the socket peer (see StaffAuthController).
// Each read is its own route, so the guard refuses (permission or own account) before any driver query runs.
@AdminRoute()
@Controller('admin/drivers')
export class AdminDriversController {
  constructor(private readonly drivers: AdminDriversService) {}

  @Get(':userId')
  @RequirePermission('drivers.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(adminDriverDetailSchema)
  detail(@Param('userId', ParseUUIDPipe) userId: string): Promise<AdminDriverDetail> {
    return this.drivers.detail(userId);
  }

  @Get(':userId/verifications')
  @RequirePermission('drivers.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(adminDriverVerificationHistoryPageSchema)
  verifications(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query() query: AdminDriverVerificationListQueryDto,
  ): Promise<AdminDriverVerificationHistoryPage> {
    return this.drivers.verifications(userId, query);
  }

  @Get(':userId/rides')
  @RequirePermission('drivers.view', 'rides.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(adminDriverRidesPageSchema)
  rides(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query() query: AdminDriverVerificationListQueryDto,
  ): Promise<AdminDriverRidesPage> {
    return this.drivers.rides(s, userId, query);
  }

  @Get(':userId/ratings')
  @RequirePermission('drivers.view', 'users.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(adminDriverRatingsPageSchema)
  ratings(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query() query: AdminDriverVerificationListQueryDto,
  ): Promise<AdminDriverRatingsPage> {
    return this.drivers.ratings(userId, query);
  }

  @Get(':userId/balance')
  @RequirePermission('drivers.view', 'ledger.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(adminDriverBalanceSchema)
  balance(@Param('userId', ParseUUIDPipe) userId: string): Promise<AdminDriverBalance> {
    return this.drivers.balance(userId);
  }

  @Post(':userId/suspend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drivers.suspend')
  @Idempotent()
  @ZodSerializerDto(AdminDriverStateDto)
  suspend(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: AdminDriverNoteDto,
    @Ip() ip: string,
  ): Promise<AdminDriverState> {
    return this.drivers.move(s.staffUserId, userId, 'suspend', body.reason, ip);
  }

  @Post(':userId/unsuspend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drivers.unsuspend')
  @Idempotent()
  @ZodSerializerDto(AdminDriverStateDto)
  unsuspend(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: AdminDriverNoteDto,
    @Ip() ip: string,
  ): Promise<AdminDriverState> {
    return this.drivers.move(s.staffUserId, userId, 'unsuspend', body.reason, ip);
  }

  @Post(':userId/ban')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drivers.ban')
  @Idempotent()
  @ZodSerializerDto(AdminDriverStateDto)
  ban(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: BanDriverDto,
    @Ip() ip: string,
  ): Promise<AdminDriverState> {
    return this.drivers.move(s.staffUserId, userId, 'ban', body.reason, ip);
  }
}
