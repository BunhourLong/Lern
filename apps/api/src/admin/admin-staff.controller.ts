import type { AdminStaffListPage, RevokeAllStaffSessionsResponse, StaffAccountDetail } from '@lern/contracts';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, AdminRule, CurrentStaff, noSelfStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminStaffService } from './admin-staff.service';
import {
  AdminStaffListPageDto,
  AdminStaffListQueryDto,
  DisableStaffDto,
  OptionalStaffReasonDto,
  ReplaceStaffRolesDto,
  RevokeAllStaffSessionsResponseDto,
  StaffAccountDetailDto,
  UpdateStaffLinkedUserDto,
} from './dto/admin-staff.dto';

// Staff accounts: read with staff.view; every write needs staff.manage (plus staff.view when it answers with the account),
// never on the own account (noSelfStaff runs before ParseUUIDPipe, so the service re-checks on the parsed id). The ip is
// the socket peer (see StaffAuthController).
@AdminRoute()
@Controller('admin/staff')
export class AdminStaffController {
  constructor(private readonly staff: AdminStaffService) {}

  @Get()
  @RequirePermission('staff.view')
  @ZodSerializerDto(AdminStaffListPageDto)
  list(@Query() query: AdminStaffListQueryDto): Promise<AdminStaffListPage> {
    return this.staff.list(query);
  }

  @Get(':id')
  @RequirePermission('staff.view')
  @ZodSerializerDto(StaffAccountDetailDto)
  get(@Param('id', ParseUUIDPipe) id: string): Promise<StaffAccountDetail> {
    return this.staff.get(id);
  }

  @Post(':id/disable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('staff.view', 'staff.manage')
  @AdminRule(noSelfStaff('id'))
  @Idempotent()
  @ZodSerializerDto(StaffAccountDetailDto)
  disable(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DisableStaffDto,
    @Ip() ip: string,
  ): Promise<StaffAccountDetail> {
    return this.staff.disable(s.staffUserId, id, body.reason, ip);
  }

  @Post(':id/enable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('staff.view', 'staff.manage')
  @AdminRule(noSelfStaff('id'))
  @Idempotent()
  @ZodSerializerDto(StaffAccountDetailDto)
  enable(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: OptionalStaffReasonDto,
    @Ip() ip: string,
  ): Promise<StaffAccountDetail> {
    return this.staff.enable(s.staffUserId, id, body.reason, ip);
  }

  @Put(':id/roles')
  @RequirePermission('staff.view', 'staff.manage')
  @AdminRule(noSelfStaff('id'))
  @Idempotent()
  @ZodSerializerDto(StaffAccountDetailDto)
  replaceRoles(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReplaceStaffRolesDto,
    @Ip() ip: string,
  ): Promise<StaffAccountDetail> {
    return this.staff.replaceRoles(s.staffUserId, id, body, ip);
  }

  @Patch(':id/linked-user')
  @RequirePermission('staff.view', 'staff.manage')
  @AdminRule(noSelfStaff('id'))
  @Idempotent()
  @ZodSerializerDto(StaffAccountDetailDto)
  setLinkedUser(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateStaffLinkedUserDto,
    @Ip() ip: string,
  ): Promise<StaffAccountDetail> {
    return this.staff.setLinkedUser(s.staffUserId, id, body, ip);
  }

  @Delete(':id/sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('staff.manage')
  @AdminRule(noSelfStaff('id'))
  @Idempotent()
  revokeSession(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Ip() ip: string,
  ): Promise<void> {
    return this.staff.revokeSession(s.staffUserId, id, sessionId, ip);
  }

  @Post(':id/sessions/revoke-all')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('staff.manage')
  @AdminRule(noSelfStaff('id'))
  @Idempotent()
  @ZodSerializerDto(RevokeAllStaffSessionsResponseDto)
  revokeAllSessions(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: OptionalStaffReasonDto,
    @Ip() ip: string,
  ): Promise<RevokeAllStaffSessionsResponse> {
    return this.staff.revokeAllSessions(s.staffUserId, id, body.reason, ip);
  }
}
