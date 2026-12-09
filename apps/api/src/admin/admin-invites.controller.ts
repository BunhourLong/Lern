import type { AdminInviteListPage, StaffInviteCreated, StaffInviteItem } from '@lern/contracts';
import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { ServerResponse as Response } from 'node:http';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, CurrentStaff, RequireAnyPermission, RequirePermission, StaffPublic, type StaffSessionContext } from './admin.decorators';
import { AdminInvitesService } from './admin-invites.service';
import {
  AcceptStaffInviteDto,
  AdminInviteListPageDto,
  AdminInviteListQueryDto,
  CreateStaffInviteDto,
  StaffInviteCreatedDto,
  StaffInviteItemDto,
} from './dto/admin-invites.dto';
import { OptionalStaffReasonDto } from './dto/admin-staff.dto';
import { requireJson } from './staff-auth.controller';

// Staff invites. Create is never @Idempotent: the stored replay would keep the raw token. The ip is the socket peer
// (see StaffAuthController).
@AdminRoute()
@Controller('admin/invites')
export class AdminInvitesController {
  constructor(private readonly invites: AdminInvitesService) {}

  @Get()
  @RequireAnyPermission('staff.invite', 'staff.view')
  @ZodSerializerDto(AdminInviteListPageDto)
  list(@Query() query: AdminInviteListQueryDto): Promise<AdminInviteListPage> {
    return this.invites.list(query);
  }

  @Post()
  @RequirePermission('staff.invite')
  @ZodSerializerDto(StaffInviteCreatedDto)
  create(@CurrentStaff() s: StaffSessionContext, @Body() body: CreateStaffInviteDto, @Ip() ip: string): Promise<StaffInviteCreated> {
    return this.invites.create(s.staffUserId, body, ip);
  }

  // The invite link's page posts here, signed out. JSON only, like login: a cross-site form can't post it.
  @Post('accept')
  @StaffPublic()
  @HttpCode(HttpStatus.NO_CONTENT)
  accept(
    @Body() body: AcceptStaffInviteDto,
    @Ip() ip: string,
    @Headers('content-type') contentType: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    requireJson(res, contentType);
    return this.invites.accept(body, ip);
  }

  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('staff.invite')
  @Idempotent()
  @ZodSerializerDto(StaffInviteItemDto)
  revoke(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: OptionalStaffReasonDto,
    @Ip() ip: string,
  ): Promise<StaffInviteItem> {
    return this.invites.revoke(s.staffUserId, id, body.reason, ip);
  }
}
