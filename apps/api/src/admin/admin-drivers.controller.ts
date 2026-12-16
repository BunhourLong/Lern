import type { AdminDriverState } from '@lern/contracts';
import { Body, Controller, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, CurrentStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminDriversService } from './admin-drivers.service';
import { AdminDriverNoteDto, AdminDriverStateDto, BanDriverDto } from './dto/admin-drivers.dto';

// Suspend, unsuspend and ban a driver by user id, each under its own permission. The service re-checks it, and refuses
// the staff member's own driver account, inside the move's transaction. The ip is the socket peer (see StaffAuthController).
@AdminRoute()
@Controller('admin/drivers')
export class AdminDriversController {
  constructor(private readonly drivers: AdminDriversService) {}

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
