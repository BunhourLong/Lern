import type { Availability, DriverProfile, DriverVerificationAttempt, Earnings } from '@lern/contracts';
import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { type AuthUser, CurrentUser, Roles } from '../auth/auth.decorators';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { ApplyDriverDto } from './dto/apply-driver.dto';
import { AvailabilityDto, SetAvailabilityDto } from './dto/set-availability.dto';
import { DriverProfileDto } from './dto/driver-profile.dto';
import { DriverVerificationAttemptDto } from './dto/driver-verification.dto';
import { EarningsDto, EarningsQueryDto } from './dto/earnings.dto';
import { SubmitDriverVerificationDto } from './dto/submit-driver-verification.dto';
import { DriversService } from './drivers.service';

// "me" routes only: the caller's id comes from the token, so there is no other driver's id to tamper with
@Controller('drivers/me')
export class DriversController {
  constructor(private readonly drivers: DriversService) {}

  // Any signed-in user may apply; the driver role is granted here, so no @Roles
  @Post()
  @Idempotent()
  @ZodSerializerDto(DriverProfileDto)
  apply(@CurrentUser() user: AuthUser, @Body() body: ApplyDriverDto): Promise<DriverProfile> {
    return this.drivers.apply(user.id, body);
  }

  @Get()
  @ZodSerializerDto(DriverProfileDto)
  profile(@CurrentUser() user: AuthUser): Promise<DriverProfile> {
    return this.drivers.profile(user.id);
  }

  // No @Roles: a non-driver gets 404 like GET; verification is checked in the service, only for going online
  @Put('availability')
  @Idempotent()
  @ZodSerializerDto(AvailabilityDto)
  setAvailability(@CurrentUser() user: AuthUser, @Body() body: SetAvailabilityDto): Promise<Availability> {
    return this.drivers.setOnline(user.id, body.online);
  }

  // No @Roles, like GET: a non-driver gets 404; pending and suspended drivers still see what they earned
  @Get('earnings')
  @ZodSerializerDto(EarningsDto)
  earnings(@CurrentUser() user: AuthUser, @Query() query: EarningsQueryDto): Promise<Earnings> {
    return this.drivers.earnings(user.id, query);
  }

  // Not @VerifiedDriver(): the drivers still waiting for review are the ones who verify. No body, like an offer accept:
  // the driver comes from the token and the server picks the provider, so nothing a client sends is read.
  @Post('verification')
  @Roles('driver')
  @Idempotent()
  @ZodSerializerDto(DriverVerificationAttemptDto)
  startVerification(@CurrentUser() user: AuthUser): Promise<DriverVerificationAttempt> {
    return this.drivers.startVerification(user.id);
  }

  // The id stays a plain string: a malformed one answers the same 404 as someone else's attempt
  @Post('verification/:id/submit')
  @Roles('driver')
  @Idempotent()
  @HttpCode(HttpStatus.OK)
  @ZodSerializerDto(DriverVerificationAttemptDto)
  submitVerification(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: SubmitDriverVerificationDto,
  ): Promise<DriverVerificationAttempt> {
    return this.drivers.submitVerification(user.id, id, body.licenceQrText);
  }

  @Get('verification')
  @Roles('driver')
  @ZodSerializerDto(DriverVerificationAttemptDto)
  verification(@CurrentUser() user: AuthUser): Promise<DriverVerificationAttempt> {
    return this.drivers.latestVerification(user.id);
  }
}
