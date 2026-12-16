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

@Module({})
export class DriversModule {
  static forRoot(config: DriversConfig): DynamicModule {
    return {
      module: DriversModule,
      // Global, like PricingModule: rides, matching, location and @VerifiedDriver() use DriversService without
      // passing config on
      global: true,
      imports: [OutboxModule, UsersModule],
      controllers: [DriversController],
      providers: [
        { provide: DRIVERS_CONFIG, useValue: config },
        // parseEnv refuses dev in production
        { provide: KycProvider, useFactory: () => (config.KYC_PROVIDER === 'dev' ? new DevKycProvider() : new ManualKycProvider()) },
        DriversRepository,
        DriversService,
      ],
      exports: [DriversService],
    };
  }
}
