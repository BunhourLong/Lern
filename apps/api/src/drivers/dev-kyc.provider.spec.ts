import { DevKycProvider } from './dev-kyc.provider';

it('approves on start, with no liveness prompt', () => {
  expect(new DevKycProvider().start()).toEqual({ provider: 'dev', livenessPrompt: null, status: 'approved' });
});

it('refuses to be built in production', () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    expect(() => new DevKycProvider()).toThrow(/production/);
  } finally {
    process.env.NODE_ENV = before;
  }
});
