import {
  type AdminUserDetail,
  type AdminUserNote,
  type AdminUserNotesPage,
  type AdminUserPhone,
  type AdminUserRatingsPage,
  adminUserRatingsPageSchema,
  type AdminUserRidesPage,
  adminUserRidesPageSchema,
  type AdminUserSearchResult,
  IDEMPOTENCY_KEY_HEADER,
  idempotencyKeySchema,
} from '@lern/contracts';
import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, AdminRule, CurrentStaff, noSelfUser, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminUsersService } from './admin-users.service';
import { AdminDriverVerificationListQueryDto } from './dto/admin-driver-verifications.dto';
import { OptionalStaffReasonDto } from './dto/admin-staff.dto';
import {
  AdminUserDetailDto,
  AdminUserNoteDto,
  AdminUserNotesPageDto,
  AdminUserPhoneDto,
  AdminUserSearchDto,
  AdminUserSearchResultDto,
  CreateUserNoteDto,
  RevealUserPhoneDto,
} from './dto/admin-users.dto';

@AdminRoute()
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  // A POST only so the number stays out of URLs and access logs; it writes nothing
  @Post('search')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('users.view')
  @ZodSerializerDto(AdminUserSearchResultDto)
  search(@CurrentStaff() s: StaffSessionContext, @Body() body: AdminUserSearchDto): Promise<AdminUserSearchResult> {
    return this.users.search(s, body.phone);
  }

  @Get(':userId')
  @RequirePermission('users.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(AdminUserDetailDto)
  detail(@Param('userId', ParseUUIDPipe) userId: string): Promise<AdminUserDetail> {
    return this.users.detail(userId.toLowerCase());
  }

  @Get(':userId/rides')
  @RequirePermission('users.view', 'rides.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(adminUserRidesPageSchema)
  rides(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query() query: AdminDriverVerificationListQueryDto,
  ): Promise<AdminUserRidesPage> {
    return this.users.rides(s, userId.toLowerCase(), query);
  }

  @Get(':userId/ratings')
  @RequirePermission('users.view')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(adminUserRatingsPageSchema)
  ratings(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query() query: AdminDriverVerificationListQueryDto,
  ): Promise<AdminUserRatingsPage> {
    return this.users.ratings(userId.toLowerCase(), query);
  }

  @Post(':userId/phone/reveal')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('users.phone.reveal')
  @AdminRule(noSelfUser('userId')) // here too: a replayed key skips the service's check
  @Idempotent()
  @ZodSerializerDto(AdminUserPhoneDto)
  reveal(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: RevealUserPhoneDto,
    @Ip() ip: string,
  ): Promise<AdminUserPhone> {
    return this.users.revealPhone(s.staffUserId, userId.toLowerCase(), body.reason, ip);
  }

  // users.view too: a role that only reads users (auditor) doesn't read staff's free text
  @Get(':userId/notes')
  @RequirePermission('users.view', 'users.note')
  @AdminRule(noSelfUser('userId'))
  @ZodSerializerDto(AdminUserNotesPageDto)
  notes(@Param('userId', ParseUUIDPipe) userId: string, @Query() query: AdminDriverVerificationListQueryDto): Promise<AdminUserNotesPage> {
    return this.users.notes(userId.toLowerCase(), query);
  }

  // The key is required: nothing else would stop a retry from adding the note twice
  @Post(':userId/notes')
  @RequirePermission('users.note')
  @AdminRule(noSelfUser('userId')) // as for reveal
  @Idempotent()
  @ZodSerializerDto(AdminUserNoteDto)
  addNote(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Headers(IDEMPOTENCY_KEY_HEADER) key: string | undefined,
    @Body() body: CreateUserNoteDto,
    @Ip() ip: string,
  ): Promise<AdminUserNote> {
    if (!key) throw new BadRequestException('Idempotency-Key must be a UUID');
    return this.users.addNote(s.staffUserId, userId.toLowerCase(), body.body, ip);
  }

  // One key per intervention. Its receipt commits with revocation so a retry cannot end a later login.
  // Existing access tokens remain usable until expiry (at most 15 minutes), including for reconnect.
  @Post(':userId/force-logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('users.force_logout')
  forceLogout(
    @CurrentStaff() s: StaffSessionContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Headers(IDEMPOTENCY_KEY_HEADER) key: string | undefined,
    @Body() body: OptionalStaffReasonDto,
    @Ip() ip: string,
  ): Promise<void> {
    const parsed = idempotencyKeySchema.safeParse(key);
    if (!parsed.success) throw new BadRequestException('Idempotency-Key must be a UUID');
    return this.users.forceLogout(s.staffUserId, userId.toLowerCase(), parsed.data.toLowerCase(), body.reason, ip);
  }
}
