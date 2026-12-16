import { Injectable } from '@nestjs/common';
import { requireLocalProvider } from '../shared/config/env';
import { OtpProvider } from './otp.provider';

const DEV_CODE = '000000';

// Dev/test only (OTP_PROVIDER=dev): sends nothing and accepts one fixed code for every phone
@Injectable()
export class DevOtpProvider extends OtpProvider {
  constructor() {
    super();
    requireLocalProvider();
  }

  send(): Promise<void> {
    return Promise.resolve();
  }

  check(_phone: string, code: string): Promise<boolean> {
    return Promise.resolve(code === DEV_CODE);
  }
}
