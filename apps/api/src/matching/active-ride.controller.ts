import type { ActiveRides } from '@lern/contracts';
import { Controller, Get, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { type AuthUser, CurrentUser } from '../auth/auth.decorators';
import { ActiveRidesQueryDto } from './dto/active-rides-query.dto';
import { ActiveRidesDto } from './dto/active-rides.dto';
import { MatchingService } from './matching.service';

// The reconnect snapshot: what the caller is riding and driving right now, the offer they hold, and how what their
// phone still names stands. No @Roles: it only ever returns the caller's own. Lives in matching because offers do
// (rides can't import matching).
@Controller('me')
export class ActiveRideController {
  constructor(private readonly matching: MatchingService) {}

  @Get('active-ride')
  @ZodSerializerDto(ActiveRidesDto)
  active(@CurrentUser() user: AuthUser, @Query() held: ActiveRidesQueryDto): Promise<ActiveRides> {
    return this.matching.activeRides(user.id, held);
  }
}
