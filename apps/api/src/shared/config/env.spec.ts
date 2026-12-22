import { parseEnv } from './env';

const valid = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://lern:lern@127.0.0.1:5432/lern',
  REDIS_URL: 'redis://127.0.0.1:6379',
  OTP_PROVIDER: 'dev',
  PUSH_PROVIDER: 'dev',
  KYC_PROVIDER: 'manual',
  JWT_SECRET: 'a-test-secret-that-is-32-chars-long',
  MEDIA_STORE_PROVIDER: 'local',
  MEDIA_LOCAL_DIR: '/var/lern/media',
};

const s3 = {
  MEDIA_STORE_PROVIDER: 's3',
  MEDIA_LOCAL_DIR: undefined,
  S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  S3_REGION: 'auto',
  S3_BUCKET: 'lern-verification',
  S3_ACCESS_KEY_ID: 'fixture-key-id',
  S3_SECRET_ACCESS_KEY: 'fixture-s3cret',
};

const nonLocal = {
  ...valid,
  NODE_ENV: 'production',
  OTP_PROVIDER: 'telegram',
  TELEGRAM_GATEWAY_TOKEN: 'fixture',
  PUSH_PROVIDER: 'fcm',
  FIREBASE_SERVICE_ACCOUNT_PATH: '/fixture.json',
  ...s3,
};

const providers = ['OTP_PROVIDER', 'PUSH_PROVIDER', 'KYC_PROVIDER', 'STAFF_MFA_PROVIDER'];

describe.each([undefined, 'production', 'staging', 'dev', 'Test', 'development '])('NODE_ENV=%s', (NODE_ENV) => {
  const env = { ...nonLocal, NODE_ENV };

  it.each(providers)('rejects %s=dev even with admin disabled', (key) => {
    expect(() => parseEnv({ ...env, [key]: 'dev' })).toThrow(new RegExp(key));
  });

  it('accepts safe settings only with secure cookies', () => {
    expect(parseEnv(env).ADMIN_COOKIE_SECURE).toBe(true);
    expect(() => parseEnv({ ...env, ADMIN_COOKIE_SECURE: 'false' })).toThrow(/ADMIN_COOKIE_SECURE/);
  });
});

it.each(['development', 'test'])('allows the local simulator and admin on HTTP in %s', (NODE_ENV) => {
  const local = { ...valid, NODE_ENV, KYC_PROVIDER: 'dev', ADMIN_ENABLED: 'true', STAFF_MFA_PROVIDER: 'dev' };
  expect(parseEnv({ ...local, ADMIN_COOKIE_SECURE: 'false' }).ADMIN_COOKIE_SECURE).toBe(false);
});

it('rejects an env without DATABASE_URL and REDIS_URL, naming both', () => {
  expect(() => parseEnv({})).toThrow(/DATABASE_URL[\s\S]*REDIS_URL/);
});

it('returns typed config with defaults for a valid env', () => {
  expect(parseEnv(valid)).toEqual({
    ...valid,
    PORT: 3000,
    LOG_LEVEL: 'info',
    TELEGRAM_GATEWAY_URL: 'https://gatewayapi.telegram.org',
    OFFER_TTL_SECONDS: 15,
    SEARCH_DEADLINE_SECONDS: 90,
    SWEEP_INTERVAL_MS: 5000,
    RECONCILE_INTERVAL_MS: 30000,
    MATCHING_WORKER: true,
    QUEUE_PREFIX: 'lern',
    OSRM_URL: 'http://127.0.0.1:5050',
    PRESENCE_INTERVAL_MS: 5000,
    DRIVER_STALE_SECONDS: 30,
    DRIVER_TIMEOUT_SECONDS: 300,
    STUCK_GAP_SECONDS: 600,
    STUCK_CAP_SECONDS: 7200,
    SURGE_INTERVAL_MS: 60000,
    SURGE_SLOPE_BP: 5000,
    SURGE_CAP_BP: 20000,
    SURGE_MAX_STEP_BP: 1000,
    DRIVER_DEBT_LIMIT_MINOR: 40000,
    MAINTENANCE: false,
    KHR_PER_USD: 4000,
    ADMIN_ENABLED: false,
    ADMIN_COOKIE_SECURE: true,
    S3_FORCE_PATH_STYLE: true,
    MEDIA_PURGE_INTERVAL_MS: 3600000,
  });
});

describe('verification media store', () => {
  it('has no default provider, so no deploy keeps identity captures on a local disk by accident', () => {
    expect(() => parseEnv({ ...valid, MEDIA_STORE_PROVIDER: undefined })).toThrow(/MEDIA_STORE_PROVIDER/);
    expect(() => parseEnv({ ...valid, MEDIA_STORE_PROVIDER: 'disk' })).toThrow(/MEDIA_STORE_PROVIDER/);
  });

  it('needs an absolute MEDIA_LOCAL_DIR for local', () => {
    expect(() => parseEnv({ ...valid, MEDIA_LOCAL_DIR: undefined })).toThrow(/MEDIA_LOCAL_DIR/);
    expect(() => parseEnv({ ...valid, MEDIA_LOCAL_DIR: 'tmp/media' })).toThrow(/MEDIA_LOCAL_DIR/);
  });

  it.each([undefined, 'production', 'staging', 'Test'])('refuses local with NODE_ENV=%s', (NODE_ENV) => {
    expect(() => parseEnv({ ...nonLocal, NODE_ENV, MEDIA_STORE_PROVIDER: 'local', MEDIA_LOCAL_DIR: '/var/lern/media' })).toThrow(
      /MEDIA_STORE_PROVIDER/,
    );
  });

  it('accepts s3 with its five keys, path-style by default, in production', () => {
    expect(parseEnv(nonLocal)).toMatchObject({ ...s3, MEDIA_LOCAL_DIR: undefined, S3_FORCE_PATH_STYLE: true });
    expect(parseEnv({ ...nonLocal, S3_FORCE_PATH_STYLE: 'false' }).S3_FORCE_PATH_STYLE).toBe(false);
  });

  it('requires each s3 key, naming only the missing one and never echoing the secret', () => {
    const keys = ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
    for (const key of keys) {
      const run = () => parseEnv({ ...valid, ...s3, [key]: undefined });
      expect(run).toThrow(new RegExp(key));
      for (const other of keys.filter((k) => k !== key)) expect(run).not.toThrow(new RegExp(`${other}\\b`));
    }
    const run = () => parseEnv({ ...valid, ...s3, S3_BUCKET: 'Bad/Bucket' });
    expect(run).toThrow(/S3_BUCKET/);
    expect(run).not.toThrow(/fixture-s3cret/);
  });

  it('needs an https S3_ENDPOINT outside development and test', () => {
    const http = { S3_ENDPOINT: 'http://127.0.0.1:9000' };
    expect(parseEnv({ ...valid, ...s3, ...http }).S3_ENDPOINT).toBe(http.S3_ENDPOINT);
    expect(() => parseEnv({ ...nonLocal, ...http })).toThrow(/S3_ENDPOINT/);
  });

  it('runs the purge sweep hourly unless set, and 0 turns it off', () => {
    expect(parseEnv({ ...valid, MEDIA_PURGE_INTERVAL_MS: '0' }).MEDIA_PURGE_INTERVAL_MS).toBe(0);
    expect(() => parseEnv({ ...valid, MEDIA_PURGE_INTERVAL_MS: '-1' })).toThrow(/MEDIA_PURGE_INTERVAL_MS/);
  });
});

it('rejects a negative driver debt limit', () => {
  expect(() => parseEnv({ ...valid, DRIVER_DEBT_LIMIT_MINOR: '-1' })).toThrow(/DRIVER_DEBT_LIMIT_MINOR/);
});

it('reads MATCHING_WORKER=false as off, not as a truthy string', () => {
  expect(parseEnv({ ...valid, MATCHING_WORKER: 'false' }).MATCHING_WORKER).toBe(false);
});

it('reads MAINTENANCE=true as on and MAINTENANCE=false as off, not as a truthy string', () => {
  expect(parseEnv({ ...valid, MAINTENANCE: 'true' }).MAINTENANCE).toBe(true);
  expect(parseEnv({ ...valid, MAINTENANCE: 'false' }).MAINTENANCE).toBe(false);
});

it('requires the iOS store URL with a minimum version, and the reverse, naming the missing key', () => {
  const noStoreUrl = () => parseEnv({ ...valid, APP_MIN_VERSION_IOS: '1.2.3' });
  expect(noStoreUrl).toThrow(/APP_STORE_URL_IOS/);
  expect(noStoreUrl).not.toThrow(/APP_MIN_VERSION_IOS/);
  const noMinVersion = () => parseEnv({ ...valid, APP_STORE_URL_IOS: 'https://apps.apple.com/app/id1' });
  expect(noMinVersion).toThrow(/APP_MIN_VERSION_IOS/);
  expect(noMinVersion).not.toThrow(/APP_STORE_URL_IOS/);
});

it('requires the Android store URL with a minimum version, and the reverse, naming the missing key', () => {
  const noStoreUrl = () => parseEnv({ ...valid, APP_MIN_VERSION_ANDROID: '4.5' });
  expect(noStoreUrl).toThrow(/APP_STORE_URL_ANDROID/);
  expect(noStoreUrl).not.toThrow(/APP_MIN_VERSION_ANDROID/);
  const noMinVersion = () => parseEnv({ ...valid, APP_STORE_URL_ANDROID: 'https://play.google.com/store/apps/details?id=com.lern.app' });
  expect(noMinVersion).toThrow(/APP_MIN_VERSION_ANDROID/);
  expect(noMinVersion).not.toThrow(/APP_STORE_URL_ANDROID/);
});

it('rejects app versions the stores would not show, and a store URL that is not https', () => {
  const storeUrl = { APP_STORE_URL_IOS: 'https://apps.apple.com/app/id1' };
  expect(() => parseEnv({ ...valid, ...storeUrl, APP_MIN_VERSION_IOS: 'v1.2' })).toThrow(/APP_MIN_VERSION_IOS/);
  expect(() => parseEnv({ ...valid, ...storeUrl, APP_MIN_VERSION_IOS: '1.2.3.4' })).toThrow(/APP_MIN_VERSION_IOS/);
  expect(() =>
    parseEnv({ ...valid, APP_MIN_VERSION_IOS: '1.2', APP_STORE_URL_IOS: 'http://apps.apple.com/app/id1' }),
  ).toThrow(/APP_STORE_URL_IOS/);
});

it('parses a minimum version and store URL for both platforms', () => {
  const config = parseEnv({
    ...valid,
    APP_MIN_VERSION_IOS: '1.2.3',
    APP_STORE_URL_IOS: 'https://apps.apple.com/app/id1',
    APP_MIN_VERSION_ANDROID: '4.5',
    APP_STORE_URL_ANDROID: 'https://play.google.com/store/apps/details?id=com.lern.app',
  });
  expect(config).toMatchObject({
    APP_MIN_VERSION_IOS: '1.2.3',
    APP_STORE_URL_IOS: 'https://apps.apple.com/app/id1',
    APP_MIN_VERSION_ANDROID: '4.5',
    APP_STORE_URL_ANDROID: 'https://play.google.com/store/apps/details?id=com.lern.app',
  });
});

it('coerces PORT from the string the environment provides', () => {
  expect(parseEnv({ ...valid, PORT: '8080' }).PORT).toBe(8080);
});

it('rejects a URL with the wrong scheme without echoing it (URLs carry passwords)', () => {
  const run = () => parseEnv({ ...valid, DATABASE_URL: 'mysql://lern:s3cret@db/lern' });
  expect(run).toThrow(/DATABASE_URL/);
  expect(run).not.toThrow(/s3cret/);
});

it('has no default OTP provider, so no deploy gets the fixed dev code by accident', () => {
  expect(() => parseEnv({ ...valid, OTP_PROVIDER: undefined })).toThrow(/OTP_PROVIDER/);
  expect(() => parseEnv({ ...valid, OTP_PROVIDER: 'twilio' })).toThrow(/OTP_PROVIDER/);
});

it('has no default KYC provider, so no deploy auto-approves drivers by accident', () => {
  expect(() => parseEnv({ ...valid, KYC_PROVIDER: undefined })).toThrow(/KYC_PROVIDER/);
  expect(() => parseEnv({ ...valid, KYC_PROVIDER: 'didit' })).toThrow(/KYC_PROVIDER/);
  expect(parseEnv({ ...valid, KYC_PROVIDER: 'dev' }).KYC_PROVIDER).toBe('dev');
});

it('refuses the dev KYC provider in production', () => {
  expect(() => parseEnv({ ...nonLocal, KYC_PROVIDER: 'dev' })).toThrow(/not allowed in production\n.*KYC_PROVIDER/);
  expect(parseEnv(nonLocal).KYC_PROVIDER).toBe('manual');
});

it('requires a JWT secret long enough for HS256, without echoing it', () => {
  expect(() => parseEnv({ ...valid, JWT_SECRET: undefined })).toThrow(/JWT_SECRET/);
  const run = () => parseEnv({ ...valid, JWT_SECRET: 'short-s3cret' });
  expect(run).toThrow(/JWT_SECRET/);
  expect(run).not.toThrow(/short-s3cret/);
});

it('requires a non-empty Gateway token when OTP_PROVIDER is telegram', () => {
  expect(() => parseEnv({ ...valid, OTP_PROVIDER: 'telegram' })).toThrow(/TELEGRAM_GATEWAY_TOKEN/);
  const config = parseEnv({ ...valid, OTP_PROVIDER: 'telegram', TELEGRAM_GATEWAY_TOKEN: 'tg-s3cret' });
  expect(config.TELEGRAM_GATEWAY_URL).toBe('https://gatewayapi.telegram.org');
  expect(config.TELEGRAM_GATEWAY_TOKEN).toBe('tg-s3cret');
  expect(() => parseEnv({ ...valid, OTP_PROVIDER: 'telegram', TELEGRAM_GATEWAY_TOKEN: '' })).toThrow(
    /TELEGRAM_GATEWAY_TOKEN/,
  );
});

it('has no default push provider, so no deploy silently sends no pushes', () => {
  expect(() => parseEnv({ ...valid, PUSH_PROVIDER: undefined })).toThrow(/PUSH_PROVIDER/);
  expect(() => parseEnv({ ...valid, PUSH_PROVIDER: 'apns' })).toThrow(/PUSH_PROVIDER/);
});

it('requires the service account path when PUSH_PROVIDER is fcm', () => {
  expect(() => parseEnv({ ...valid, PUSH_PROVIDER: 'fcm' })).toThrow(/FIREBASE_SERVICE_ACCOUNT_PATH/);
  expect(() => parseEnv({ ...valid, PUSH_PROVIDER: 'fcm', FIREBASE_SERVICE_ACCOUNT_PATH: '' })).toThrow(
    /FIREBASE_SERVICE_ACCOUNT_PATH/,
  );
  const config = parseEnv({ ...valid, PUSH_PROVIDER: 'fcm', FIREBASE_SERVICE_ACCOUNT_PATH: '/secrets/firebase.json' });
  expect(config.FIREBASE_SERVICE_ACCOUNT_PATH).toBe('/secrets/firebase.json');
});

describe('admin (staff) auth', () => {
  const admin = { ...valid, ADMIN_ENABLED: 'true', STAFF_MFA_PROVIDER: 'dev' };

  it('is off by default, and off it needs no MFA provider even in production', () => {
    expect(parseEnv(nonLocal)).toMatchObject({ ADMIN_ENABLED: false, NODE_ENV: 'production' });
    expect(parseEnv({ ...valid, ADMIN_ENABLED: 'false' }).ADMIN_ENABLED).toBe(false);
  });

  it('needs an MFA provider chosen when on, with no default', () => {
    expect(() => parseEnv({ ...admin, STAFF_MFA_PROVIDER: undefined })).toThrow(/STAFF_MFA_PROVIDER/);
    expect(() => parseEnv({ ...admin, STAFF_MFA_PROVIDER: 'sms' })).toThrow(/STAFF_MFA_PROVIDER/);
    expect(parseEnv(admin)).toMatchObject({ ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev', ADMIN_COOKIE_SECURE: true });
  });

  it('refuses the dev MFA provider and a non-Secure cookie in production', () => {
    expect(() => parseEnv({ ...admin, ...nonLocal })).toThrow(/STAFF_MFA_PROVIDER/);
    const insecure = () => parseEnv({ ...admin, ...nonLocal, ADMIN_COOKIE_SECURE: 'false' });
    expect(insecure).toThrow(/ADMIN_COOKIE_SECURE/);
    expect(parseEnv({ ...admin, ADMIN_COOKIE_SECURE: 'false' }).ADMIN_COOKIE_SECURE).toBe(false);
  });

  describe('duo', () => {
    const duoKeys = {
      DUO_CLIENT_ID: 'DIXXXXXXXXXXXXXXXXXX',
      DUO_CLIENT_SECRET: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      DUO_API_HOST: 'api-12345678.duosecurity.com',
      DUO_REDIRECT_URL: 'https://admin.lern.example/admin/mfa/callback',
    };
    const duo = { ...admin, STAFF_MFA_PROVIDER: 'duo', ...duoKeys };

    it('accepts duo with its four keys, in dev and production', () => {
      expect(parseEnv(duo)).toMatchObject({ STAFF_MFA_PROVIDER: 'duo', ...duoKeys });
      expect(parseEnv({ ...duo, ...nonLocal })).toMatchObject({ STAFF_MFA_PROVIDER: 'duo' });
    });

    it('requires each of the four keys, naming only the missing one', () => {
      for (const key of Object.keys(duoKeys)) {
        const run = () => parseEnv({ ...duo, [key]: undefined });
        expect(run).toThrow(new RegExp(key));
        for (const other of Object.keys(duoKeys).filter((k) => k !== key)) expect(run).not.toThrow(new RegExp(other));
      }
      // Not needed while admin is off
      expect(parseEnv({ ...valid, STAFF_MFA_PROVIDER: 'duo' }).STAFF_MFA_PROVIDER).toBe('duo');
    });

    it('checks the client id and secret lengths, never echoing the secret', () => {
      expect(() => parseEnv({ ...duo, DUO_CLIENT_ID: 'DI-too-short' })).toThrow(/DUO_CLIENT_ID/);
      const run = () => parseEnv({ ...duo, DUO_CLIENT_SECRET: 'sh0rt-duo-s3cret' });
      expect(run).toThrow(/DUO_CLIENT_SECRET/);
      expect(run).not.toThrow(/sh0rt-duo-s3cret/);
    });

    it('takes a bare API hostname: no scheme, path, port or userinfo', () => {
      for (const host of ['https://api-1.duosecurity.com', 'api-1.duosecurity.com/x', 'api-1.duosecurity.com:443', 'u@api-1.duosecurity.com', '', 'localhost']) {
        expect(() => parseEnv({ ...duo, DUO_API_HOST: host })).toThrow(/DUO_API_HOST/);
      }
    });

    it('needs an https redirect URL in production; http only for local dev', () => {
      const http = { ...duo, DUO_REDIRECT_URL: 'http://localhost:5173/admin/mfa/callback' };
      expect(parseEnv(http).DUO_REDIRECT_URL).toBe(http.DUO_REDIRECT_URL);
      for (const NODE_ENV of [undefined, 'production', 'staging']) {
        expect(() => parseEnv({ ...http, ...nonLocal, NODE_ENV })).toThrow(/DUO_REDIRECT_URL/);
      }
      expect(() => parseEnv({ ...duo, DUO_REDIRECT_URL: 'ftp://lern.example/cb' })).toThrow(/DUO_REDIRECT_URL/);
    });
  });
});
