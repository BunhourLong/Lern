import { DynamicModule, Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox.module';
import { UsersModule } from '../users/users.module';
import { DRIVERS_CONFIG, type DriversConfig } from './drivers.config';
import { DriversController } from './drivers.controller';
import { DriversRepository } from './drivers.repository';
import { DriversService } from './drivers.service';
import { DevKycProvider } from './dev-kyc.provider';
import { KycProvider } from './kyc.provider';
import { ManualKycProvider } from './manual-kyc.provider';
import { LocalVerificationMediaStore } from './local-verification-media.store';
import { S3VerificationMediaStore } from './s3-verification-media.store';
import { VerificationMediaController } from './verification-media.controller';
import { VerificationMediaRepository } from './verification-media.repository';
import { VerificationMediaService } from './verification-media.service';
import { VerificationMediaStore } from './verification-media.store';

@Module({})
export class DriversModule {
  static forRoot(config: DriversConfig): DynamicModule {
    return {
      module: DriversModule,
      // Global, like PricingModule: rides, matching, location and @VerifiedDriver() use DriversService without
      // passing config on
      global: true,
      imports: [OutboxModule, UsersModule],
      controllers: [DriversController, VerificationMediaController],
      providers: [
        { provide: DRIVERS_CONFIG, useValue: config },
        // parseEnv refuses dev in production
        { provide: KycProvider, useFactory: () => (config.KYC_PROVIDER === 'dev' ? new DevKycProvider() : new ManualKycProvider()) },
        // parseEnv refuses local outside development and test, and requires each provider's keys
        {
          provide: VerificationMediaStore,
          useFactory: () => (config.MEDIA_STORE_PROVIDER === 'local' ? new LocalVerificationMediaStore(config.MEDIA_LOCAL_DIR!) : new S3VerificationMediaStore(config)),
        },
        DriversRepository,
        DriversService,
        VerificationMediaRepository,
        VerificationMediaService,
      ],
      // The media service for the matching worker's purge sweep
      exports: [DriversService, VerificationMediaService],
    };
  }
}
