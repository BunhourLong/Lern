import { Client } from '@duosecurity/duo_universal';
import { DynamicModule, Module, type Provider } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { LocationModule } from '../location/location.module';
import { OutboxModule } from '../outbox/outbox.module';
import { RidesModule } from '../rides/rides.module';
import type { Config } from '../shared/config/env';
import { UsersModule } from '../users/users.module';
import { AdminAuditController } from './admin-audit.controller';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminAuditService } from './admin-audit.service';
import { AdminDriverVerificationsController } from './admin-driver-verifications.controller';
import { AdminDriverVerificationsService, MEDIA_GRANT_KEY } from './admin-driver-verifications.service';
import { AdminDriversController } from './admin-drivers.controller';
import { AdminDriversService } from './admin-drivers.service';
import { AdminInvitesController } from './admin-invites.controller';
import { AdminInvitesRepository } from './admin-invites.repository';
import { AdminInvitesService } from './admin-invites.service';
import { AdminRideDisputesController } from './admin-ride-disputes.controller';
import { AdminRideFlagsController } from './admin-ride-flags.controller';
import { AdminRidesController } from './admin-rides.controller';
import { AdminRidesService } from './admin-rides.service';
import { AdminRolesController } from './admin-roles.controller';
import { AdminRolesRepository } from './admin-roles.repository';
import { AdminRolesService } from './admin-roles.service';
import { AdminStaffController } from './admin-staff.controller';
import { AdminStaffRepository } from './admin-staff.repository';
import { AdminStaffService } from './admin-staff.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersRepository } from './admin-users.repository';
import { AdminUsersService } from './admin-users.service';
import { DevStaffMfaProvider } from './dev-staff-mfa.provider';
import { deriveMediaGrantKey } from './domain/media-grant';
import { deriveMfaStateKey } from './domain/mfa-state';
import { DUO_CLIENT, DuoStaffMfaProvider } from './duo-staff-mfa.provider';
import { StaffAuthController } from './staff-auth.controller';
import { StaffAuthGuard } from './staff-auth.guard';
import { StaffAuthRepository } from './staff-auth.repository';
import { ADMIN_COOKIE_SECURE, MFA_STATE_KEY, StaffAuthService } from './staff-auth.service';
import { StaffMfaProvider } from './staff-mfa.provider';

// parseEnv guarantees a provider (and Duo's keys) when admin is on; checked again for configs built some other way
function mfaProviders(config: Config): Provider[] {
  if (config.STAFF_MFA_PROVIDER === 'dev') return [{ provide: StaffMfaProvider, useClass: DevStaffMfaProvider }];
  const { DUO_CLIENT_ID: clientId, DUO_CLIENT_SECRET: clientSecret, DUO_API_HOST: apiHost, DUO_REDIRECT_URL: redirectUrl } = config;
  if (config.STAFF_MFA_PROVIDER !== 'duo' || !clientId || !clientSecret || !apiHost || !redirectUrl) {
    throw new Error('AdminModule needs STAFF_MFA_PROVIDER, and DUO_* with duo');
  }
  return [
    { provide: DUO_CLIENT, useValue: new Client({ clientId, clientSecret, apiHost, redirectUrl }) },
    { provide: StaffMfaProvider, useFactory: (client: Client) => new DuoStaffMfaProvider(client), inject: [DUO_CLIENT] },
  ];
}

// Staff web admin (PLAN.md M7). AppModule imports it only when ADMIN_ENABLED; refusing here too keeps it that way.
@Module({})
export class AdminModule {
  static forRoot(config: Config): DynamicModule {
    if (!config.ADMIN_ENABLED) throw new Error('AdminModule needs ADMIN_ENABLED=true');
    return {
      module: AdminModule,
      // DriversService and MatchingService come from their configured global modules.
      imports: [LocationModule, OutboxModule, RidesModule, UsersModule],
      controllers: [
        StaffAuthController,
        AdminRolesController,
        AdminAuditController,
        AdminStaffController,
        AdminInvitesController,
        AdminDriverVerificationsController,
        AdminDriversController,
        AdminUsersController,
        AdminRidesController,
        AdminRideFlagsController,
        AdminRideDisputesController,
      ],
      providers: [
        AdminAuditRepository,
        AdminAuditService,
        AdminDriverVerificationsService,
        AdminDriversService,
        AdminRidesService,
        AdminUsersRepository,
        AdminUsersService,
        AdminInvitesRepository,
        AdminInvitesService,
        AdminRolesRepository,
        AdminRolesService,
        AdminStaffRepository,
        AdminStaffService,
        StaffAuthRepository,
        StaffAuthService,
        ...mfaProviders(config),
        { provide: MFA_STATE_KEY, useValue: deriveMfaStateKey(config.JWT_SECRET) },
        { provide: MEDIA_GRANT_KEY, useValue: deriveMediaGrantKey(config.JWT_SECRET) },
        { provide: ADMIN_COOKIE_SECURE, useValue: config.ADMIN_COOKIE_SECURE },
        { provide: APP_GUARD, useClass: StaffAuthGuard },
      ],
      // Admin feature modules write their audit lines through it, inside their own transactions
      exports: [AdminAuditRepository],
    };
  }
}
