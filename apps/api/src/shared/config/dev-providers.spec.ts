import { Logger } from '@nestjs/common';
import { DevStaffMfaProvider } from '../../admin/dev-staff-mfa.provider';
import type { OtpProvider } from '../../auth/otp.provider';
import { DevOtpProvider } from '../../auth/dev-otp.provider';
import { DevKycProvider } from '../../drivers/dev-kyc.provider';
import { DevPushProvider } from '../../notifications/dev-push.provider';

afterEach(() => jest.restoreAllMocks());

describe.each([DevOtpProvider, DevPushProvider, DevKycProvider, DevStaffMfaProvider])('%p', (Provider) => {
  it.each([undefined, '', 'production', 'preview', 'test ', 'Development'])('refuses construction in %s', (NODE_ENV) => {
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV });
    expect(() => new Provider()).toThrow(/NODE_ENV/);
  });

  it.each(['development', 'test'])('works in %s', (NODE_ENV) => {
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV });
    expect(() => new Provider()).not.toThrow();
  });
});

it('does not log the OTP or recipient', async () => {
  const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  const provider: OtpProvider = new DevOtpProvider();
  await provider.send('synthetic-recipient');
  expect(log.mock.calls.length).toBe(0);
});
