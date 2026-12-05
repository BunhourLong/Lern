import type { StaffRoleDetail, StaffRoleListResponse } from '@lern/contracts';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, CurrentStaff, RequireAnyPermission, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminRolesService } from './admin-roles.service';
import { CreateStaffRoleDto, DeleteStaffRoleDto, StaffRoleDetailDto, StaffRoleListResponseDto, UpdateStaffRoleDto } from './dto/admin-roles.dto';

// Role catalogue and permission editor. Readable by whoever invites or manages staff; writes need roles.manage and a
// written reason. The ip is the socket peer (see StaffAuthController's trust-proxy shortcut).
@AdminRoute()
@Controller('admin/roles')
export class AdminRolesController {
  constructor(private readonly roles: AdminRolesService) {}

  @Get()
  @RequireAnyPermission('staff.view', 'staff.invite', 'roles.manage')
  @ZodSerializerDto(StaffRoleListResponseDto)
  async list(): Promise<StaffRoleListResponse> {
    return { items: await this.roles.list() };
  }

  @Get(':id')
  @RequireAnyPermission('staff.view', 'staff.invite', 'roles.manage')
  @ZodSerializerDto(StaffRoleDetailDto)
  get(@Param('id', ParseUUIDPipe) id: string): Promise<StaffRoleDetail> {
    return this.roles.get(id);
  }

  @Post()
  @RequirePermission('roles.manage')
  @Idempotent()
  @ZodSerializerDto(StaffRoleDetailDto)
  create(@CurrentStaff() staff: StaffSessionContext, @Body() body: CreateStaffRoleDto, @Ip() ip: string): Promise<StaffRoleDetail> {
    return this.roles.create(staff.staffUserId, body, ip);
  }

  @Patch(':id')
  @RequirePermission('roles.manage')
  @Idempotent()
  @ZodSerializerDto(StaffRoleDetailDto)
  update(
    @CurrentStaff() staff: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateStaffRoleDto,
    @Ip() ip: string,
  ): Promise<StaffRoleDetail> {
    return this.roles.update(staff.staffUserId, id, body, ip);
  }

  @Delete(':id')
  @RequirePermission('roles.manage')
  @Idempotent()
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentStaff() staff: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DeleteStaffRoleDto,
    @Ip() ip: string,
  ): Promise<void> {
    return this.roles.delete(staff.staffUserId, id, body.reason, ip);
  }
}
