import { DynamicModule, Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module';
import { DRIVERS_CONFIG, type DriversConfig } from './drivers.config';
import { DriversController } from './drivers.controller';
import { DriversRepository } from './drivers.repository';
import { DriversService } from './drivers.service';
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
      imports: [UsersModule],
      controllers: [DriversController],
      providers: [
        { provide: DRIVERS_CONFIG, useValue: config },
        // shortcut: manual review is the only provider; M7.1b adds a KYC_PROVIDER env choice
        { provide: KycProvider, useClass: ManualKycProvider },
        DriversRepository,
        DriversService,
      ],
      exports: [DriversService],
    };
  }
}
