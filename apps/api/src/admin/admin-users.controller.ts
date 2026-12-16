import { IDEMPOTENCY_KEY_HEADER, idempotencyKeySchema } from '@lern/contracts';
import { BadRequestException, Body, Controller, Headers, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { AdminRoute, CurrentStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminUsersService } from './admin-users.service';
import { OptionalStaffReasonDto } from './dto/admin-staff.dto';

@AdminRoute()
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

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
