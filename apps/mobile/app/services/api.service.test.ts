import {
  type Earnings,
  IDEMPOTENCY_KEY_HEADER,
  idempotencyKeySchema,
  type Receipt,
  type Ride,
} from '@lern/contracts';
import { ApiError, createApi } from './api.service';
import type { SecretStore } from './storage.service';

const ride = {
  id: '00000000-0000-4000-8000-000000000001',
  status: 'driver_arrived',
  version: 3,
  vehicleType: 'remork',
  pickup: { lat: 11.55, lng: 104.92 },
  dropoff: { lat: 11.54, lng: 104.92 },
  fare: { amountMinor: 4000, currency: 'KHR' },
} as unknown as Ride;
const tokens = (n: number) => ({
  accessToken: `access-${n}`,
  refreshToken: `r${String(n).padStart(42, '0')}`,
});

type Call = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
};
type Reply = { status: number; body?: unknown } | 'offline';

// A server that answers in order and records what it was sent
function server(...replies: Reply[]) {
  const calls: Call[] = [];
  const fetch = jest.fn(async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method ?? 'GET',
      path: url.replace('http://api.test', ''),
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const reply = replies.shift() ?? { status: 500 };
    if (reply === 'offline') throw new TypeError('Network request failed');
    return {
      status: reply.status,
      ok: reply.status < 300,
      text: async () =>
        reply.body === undefined ? '' : JSON.stringify(reply.body),
    };
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}
function secret(initial?: string) {
  let value = initial;
  const store: SecretStore = {
    get: async () => value,
    set: async v => {
      value = v;
    },
    clear: async () => {
      value = undefined;
    },
  };
  return { store, now: () => value };
}
// A Keychain that rejects, like a locked device or one that cannot be reached
function failingSecret(fails: 'get' | 'clear', initial?: string) {
  let value = initial;
  const store: SecretStore = {
    get: async () => {
      if (fails === 'get') throw new Error('Keychain unavailable');
      return value;
    },
    set: async v => {
      value = v;
    },
    clear: async () => {
      if (fails === 'clear') throw new Error('Keychain unavailable');
      value = undefined;
    },
  };
  return { store, now: () => value };
}
const api = (
  s: ReturnType<typeof server>,
  refresh = secret(),
  onSignedOut = jest.fn(),
) => ({
  api: createApi({
    baseUrl: 'http://api.test',
    fetch: s.fetch,
    refreshToken: refresh.store,
    onSignedOut,
  }),
  refresh,
  onSignedOut,
});

it('signs in with a code, keeps the refresh token in the secret store, and sends the access token', async () => {
  const s = server(
    { status: 200, body: tokens(1) },
    { status: 200, body: ride },
  );
  const { api: client, refresh } = api(s);
  await client.verifyOtp('+85512345678', '000000');
  expect(refresh.now()).toBe(tokens(1).refreshToken);
  expect(await client.step(ride.id, 'arrive')).toEqual(ride);
  expect(s.calls[1]).toMatchObject({
    method: 'POST',
    path: `/rides/${ride.id}/arrive`,
    headers: { authorization: 'Bearer access-1' },
  });
});

it('registers this phone for pushes, with a key, and accepts the empty 204', async () => {
  const s = server({ status: 200, body: tokens(1) }, { status: 204 });
  const { api: client } = api(s);
  await client.verifyOtp('+85512345678', '000000');
  await expect(
    client.registerDevice('fcm-token', 'android', 'km'),
  ).resolves.toBeUndefined();
  expect(s.calls[1]).toMatchObject({
    method: 'PUT',
    path: '/me/device-token',
    body: { token: 'fcm-token', platform: 'android', locale: 'km' },
  });
  expect(
    idempotencyKeySchema.safeParse(s.calls[1].headers[IDEMPOTENCY_KEY_HEADER]).success,
  ).toBe(true);
});

it('gets authenticated ride history for either role and URL-encodes the cursor', async () => {
  const cursor = 'before+this/ride=&';
  const first = {
    items: [
      { ...ride, status: 'completed', createdAt: '2026-11-20T17:00:00.000Z' },
    ],
    nextCursor: cursor,
  };
  const last = { items: [], nextCursor: null };
  const s = server(
    { status: 200, body: tokens(1) },
    { status: 200, body: first },
    { status: 200, body: last },
    { status: 200, body: last },
  );
  const { api: client } = api(s);
  await client.verifyOtp('+85512345678', '000000');

  await expect(client.rideHistory('rider')).resolves.toEqual(first);
  await expect(client.rideHistory('rider', cursor)).resolves.toEqual(last);
  await expect(client.rideHistory('driver')).resolves.toEqual(last);
  expect(
    s.calls.slice(1).map(({ method, path, headers }) => [
      method,
      path,
      headers.authorization,
    ]),
  ).toEqual([
    ['GET', '/rides?as=rider', 'Bearer access-1'],
    [
      'GET',
      '/rides?as=rider&cursor=before%2Bthis%2Fride%3D%26',
      'Bearer access-1',
    ],
    ['GET', '/rides?as=driver', 'Bearer access-1'],
  ]);
});

it('rejects a ride history item without its timestamp', async () => {
  const s = server({ status: 200, body: { items: [ride], nextCursor: null } });
  const { api: client } = api(s);

  await expect(client.rideHistory('rider')).rejects.toMatchObject({
    status: 200,
    body: { error: 'BAD_RESPONSE' },
  });
});

it('gets and validates authenticated earnings for the given period and dates', async () => {
  const fare = { amountMinor: 30000, currency: 'KHR' } as const;
  const earnings: Earnings = {
    buckets: [
      {
        start: '2026-11-16',
        rides: 1,
        fare,
        commission: { ...fare, amountMinor: 5100 },
        earnings: { ...fare, amountMinor: 24900 },
      },
    ],
  };
  const s = server(
    { status: 200, body: tokens(1) },
    { status: 200, body: earnings },
    { status: 200, body: { buckets: [{ ...earnings.buckets[0], rides: -1 }] } },
  );
  const { api: client } = api(s);
  await client.verifyOtp('+85512345678', '000000');

  expect(client).toHaveProperty('earnings', expect.any(Function));
  const query = { by: 'week', from: '2026-09-28', to: '2026-11-21' } as const;
  await expect(client.earnings(query)).resolves.toEqual(earnings);
  expect(s.calls[1]).toMatchObject({
    method: 'GET',
    path: '/drivers/me/earnings?by=week&from=2026-09-28&to=2026-11-21',
    headers: { authorization: 'Bearer access-1' },
  });
  await expect(client.earnings(query)).rejects.toMatchObject({
    status: 200,
    body: { error: 'BAD_RESPONSE' },
  });
});

it('gets and validates an authenticated receipt with an encoded ride id', async () => {
  const receipt: Receipt = {
    rideId: ride.id,
    vehicleType: ride.vehicleType,
    pickup: ride.pickup,
    dropoff: ride.dropoff,
    completedAt: '2026-11-20T17:00:00.000Z',
    distanceM: 3449,
    durationS: 720,
    surgeBp: 10_000,
    lines: {
      trip: ride.fare,
      surge: { amountMinor: 0, currency: 'KHR' },
      bookingFee: { amountMinor: 1000, currency: 'KHR' },
    },
    total: { amountMinor: 5000, currency: 'KHR' },
    driver: null,
  };
  const s = server(
    { status: 200, body: tokens(1) },
    { status: 200, body: receipt },
    { status: 200, body: { ...receipt, distanceM: -1 } },
  );
  const { api: client } = api(s);
  await client.verifyOtp('+85512345678', '000000');

  await expect(client.receipt('ride/id?')).resolves.toEqual(receipt);
  expect(s.calls[1]).toMatchObject({
    method: 'GET',
    path: '/rides/ride%2Fid%3F/receipt',
    headers: { authorization: 'Bearer access-1' },
  });
  await expect(client.receipt(ride.id)).rejects.toMatchObject({
    status: 200,
    body: { error: 'BAD_RESPONSE' },
  });
});

it('posts a rating to the encoded ride URL with a fresh key per submission', async () => {
  const body = { stars: 4, comment: 'Smooth ride!' };
  const rating = { rideId: ride.id, ...body };
  const conflict = { code: 'ALREADY_RATED' };
  const s = server(
    { status: 200, body: tokens(1) },
    { status: 201, body: rating },
    { status: 409, body: conflict },
  );
  const { api: client } = api(s);
  await client.verifyOtp('+85512345678', '000000');

  expect(client).toHaveProperty('rate', expect.any(Function));
  await expect(client.rate('ride/id?', body)).resolves.toEqual(rating);
  await expect(client.rate('ride/id?', body)).rejects.toMatchObject({
    status: 409,
    body: conflict,
  });
  for (const call of s.calls.slice(1)) {
    expect(call).toMatchObject({
      method: 'POST',
      path: '/rides/ride%2Fid%3F/rating',
      headers: { authorization: 'Bearer access-1' },
      body,
    });
    expect(
      idempotencyKeySchema.safeParse(call.headers[IDEMPOTENCY_KEY_HEADER])
        .success,
    ).toBe(true);
  }
  expect(s.calls[1].headers[IDEMPOTENCY_KEY_HEADER]).not.toBe(
    s.calls[2].headers[IDEMPOTENCY_KEY_HEADER],
  );
});

it('posts the driver application with a key and validates the returned profile', async () => {
  const input = { vehicleType: 'moto', plate: 'PP 1' } as const;
  const profile = {
    ...input,
    verification: 'pending',
    availability: 'offline',
  };
  const s = server(
    { status: 200, body: tokens(1) },
    { status: 201, body: profile },
    { status: 201, body: { ...profile, verification: 'unknown' } },
  );
  const { api: client } = api(s);
  await client.verifyOtp('+85512345678', '000000');
  await expect(client.applyDriver(input)).resolves.toEqual(profile);
  expect(s.calls[1]).toMatchObject({
    method: 'POST',
    path: '/drivers/me',
    body: input,
    headers: { authorization: 'Bearer access-1' },
  });
  expect(
    idempotencyKeySchema.safeParse(s.calls[1].headers[IDEMPOTENCY_KEY_HEADER])
      .success,
  ).toBe(true);

  const key = '11111111-1111-4111-8111-111111111111';
  await expect(client.applyDriver(input, key)).rejects.toMatchObject({
    status: 201,
    body: { error: 'BAD_RESPONSE' },
  });
  expect(s.calls[2].headers[IDEMPOTENCY_KEY_HEADER]).toBe(key);
});

it('sends an Idempotency-Key on a mutating call: the caller’s on a retry, a fresh one otherwise', async () => {
  const s = server(
    { status: 200, body: tokens(1) },
    { status: 200, body: ride },
    { status: 200, body: ride },
  );
  const { api: client } = api(s);
  await client.verifyOtp('+85512345678', '000000');
  await client.step(ride.id, 'arrive', '11111111-1111-4111-8111-111111111111');
  await client.step(ride.id, 'arrive');
  expect(s.calls[1].headers[IDEMPOTENCY_KEY_HEADER]).toBe(
    '11111111-1111-4111-8111-111111111111',
  );
  expect(
    idempotencyKeySchema.safeParse(s.calls[2].headers[IDEMPOTENCY_KEY_HEADER])
      .success,
  ).toBe(true);
  expect(s.calls[2].headers[IDEMPOTENCY_KEY_HEADER]).not.toBe(
    s.calls[1].headers[IDEMPOTENCY_KEY_HEADER],
  );
});

it('tells offline (status 0), a refusal (its status and body) and a malformed body apart', async () => {
  const s = server(
    'offline',
    { status: 409, body: { code: 'INVALID_TRANSITION', ride } },
    { status: 200, body: { id: 'nope' } },
  );
  const { api: client } = api(s);
  await expect(client.activeRide()).rejects.toEqual(new ApiError(0, null));
  await expect(client.step(ride.id, 'start')).rejects.toEqual(
    new ApiError(409, { code: 'INVALID_TRANSITION', ride }),
  );
  await expect(client.activeRide()).rejects.toMatchObject({
    status: 200,
    body: { error: 'BAD_RESPONSE' },
  });
});

it('on a 401 refreshes once, keeps the rotated refresh token, and retries with the new access token', async () => {
  const s = server(
    { status: 401 },
    { status: 200, body: tokens(2) },
    { status: 200, body: { rider: null, driver: null, offer: null } },
  );
  const { api: client, refresh } = api(s, secret(tokens(1).refreshToken));
  expect(await client.activeRide()).toEqual({
    rider: null,
    driver: null,
    offer: null,
  });
  expect(s.calls.map(c => c.path)).toEqual([
    '/me/active-ride',
    '/auth/refresh',
    '/me/active-ride',
  ]);
  expect(s.calls[1].body).toEqual({ refreshToken: tokens(1).refreshToken });
  expect(s.calls[2].headers.authorization).toBe('Bearer access-2');
  expect(refresh.now()).toBe(tokens(2).refreshToken);
});

it('runs one refresh for several requests that hit a 401 at once', async () => {
  const empty = {
    status: 200,
    body: { rider: null, driver: null, offer: null },
  };
  const s = server(
    { status: 401 },
    { status: 401 },
    { status: 200, body: tokens(2) },
    empty,
    empty,
  );
  const { api: client } = api(s, secret(tokens(1).refreshToken));
  await Promise.all([client.activeRide(), client.activeRide()]);
  expect(s.calls.filter(c => c.path === '/auth/refresh')).toHaveLength(1);
});

it('signs out on the server with the stored refresh token, and forgets the session locally', async () => {
  const s = server({ status: 200, body: tokens(1) }, { status: 204 });
  const { api: client, refresh, onSignedOut } = api(s);
  await client.verifyOtp('+85512345678', '000000');
  await expect(client.signOut()).resolves.toBeUndefined();
  expect(s.calls.map(c => c.path)).toEqual([
    '/auth/otp/verify',
    '/auth/logout',
  ]);
  expect(s.calls[1]).toMatchObject({
    method: 'POST',
    path: '/auth/logout',
    body: { refreshToken: tokens(1).refreshToken },
  });
  expect(s.calls[1].headers).not.toHaveProperty('authorization');
  expect(s.calls[1].headers).not.toHaveProperty(IDEMPOTENCY_KEY_HEADER);
  expect([
    refresh.now(),
    client.accessToken(),
    onSignedOut.mock.calls.length,
  ]).toEqual([undefined, undefined, 1]);
});

it('signs out locally even when the logout gets no answer or an error', async () => {
  for (const reply of ['offline', { status: 500 }, { status: 401 }] as const) {
    const s = server({ status: 200, body: tokens(1) }, reply);
    const { api: client, refresh, onSignedOut } = api(s);
    await client.verifyOtp('+85512345678', '000000');
    await expect(client.signOut()).resolves.toBeUndefined();
    expect([
      refresh.now(),
      client.accessToken(),
      onSignedOut.mock.calls.length,
    ]).toEqual([undefined, undefined, 1]);
    // A 401 must not start a refresh: the session is already gone
    if (typeof reply === 'object' && reply.status === 401)
      expect(s.calls.map(c => c.path)).toEqual([
        '/auth/otp/verify',
        '/auth/logout',
      ]);
  }
});

it('signs out locally when the Keychain refuses to clear', async () => {
  const s = server({ status: 200, body: tokens(1) }, { status: 204 });
  const { api: client, onSignedOut } = api(s, failingSecret('clear'));
  await client.verifyOtp('+85512345678', '000000');
  await expect(client.signOut()).resolves.toBeUndefined();
  expect([client.accessToken(), onSignedOut.mock.calls.length]).toEqual([
    undefined,
    1,
  ]);
  // The phone kept the token, so the logout must still carry it for the server to revoke the family
  expect(s.calls[1]).toMatchObject({
    method: 'POST',
    path: '/auth/logout',
    body: { refreshToken: tokens(1).refreshToken },
  });
});

it('forgets the session before the logout is answered', async () => {
  let answer: (res: unknown) => void = () => undefined;
  const fetch = jest.fn((url: string) =>
    url.endsWith('/auth/otp/verify')
      ? Promise.resolve({
          status: 200,
          ok: true,
          text: async () => JSON.stringify(tokens(1)),
        })
      : new Promise(resolve => (answer = resolve)),
  );
  const refresh = secret();
  const onSignedOut = jest.fn();
  const client = createApi({
    baseUrl: 'http://api.test',
    fetch: fetch as unknown as typeof globalThis.fetch,
    refreshToken: refresh.store,
    onSignedOut,
  });
  await client.verifyOtp('+85512345678', '000000');
  const done = client.signOut();
  await new Promise<void>(resolve => setImmediate(() => resolve()));
  expect([
    refresh.now(),
    client.accessToken(),
    onSignedOut.mock.calls.length,
  ]).toEqual([undefined, undefined, 1]);
  expect(fetch).toHaveBeenCalledTimes(2); // verify + logout, still unanswered
  answer({ status: 204, ok: true, text: async () => '' });
  await expect(done).resolves.toBeUndefined();
});

it('sends no logout when no refresh token is stored', async () => {
  const s = server();
  const { api: client, onSignedOut } = api(s);
  await expect(client.signOut()).resolves.toBeUndefined();
  expect(s.calls).toEqual([]);
  expect(onSignedOut).toHaveBeenCalledTimes(1);
});

it('signs out locally, and sends no logout, when the Keychain refuses to hand over the token', async () => {
  const s = server({ status: 200, body: tokens(1) });
  const { api: client, onSignedOut } = api(s, failingSecret('get'));
  await client.verifyOtp('+85512345678', '000000');
  await expect(client.signOut()).resolves.toBeUndefined();
  expect([client.accessToken(), onSignedOut.mock.calls.length]).toEqual([
    undefined,
    1,
  ]);
  expect(s.calls.map(c => c.path)).toEqual(['/auth/otp/verify']);
});

it('signs out when the server refuses the refresh token, and not when the phone is offline', async () => {
  const refusedServer = server({ status: 401 }, { status: 401 });
  const refused = api(refusedServer, secret(tokens(1).refreshToken));
  await expect(refused.api.activeRide()).rejects.toMatchObject({ status: 401 });
  expect([
    refused.refresh.now(),
    refused.onSignedOut.mock.calls.length,
  ]).toEqual([undefined, 1]);
  expect(refusedServer.calls.map(c => c.path)).not.toContain('/auth/logout');

  const offline = api(
    server({ status: 401 }, 'offline'),
    secret(tokens(1).refreshToken),
  );
  await expect(offline.api.activeRide()).rejects.toEqual(new ApiError(0, null));
  expect([
    offline.refresh.now(),
    offline.onSignedOut.mock.calls.length,
  ]).toEqual([tokens(1).refreshToken, 0]);
});

it('refuses the session all the same when the Keychain cannot be cleared on a refused refresh', async () => {
  const s = server({ status: 401 }, { status: 401 });
  const { api: client, onSignedOut } = api(
    s,
    failingSecret('clear', tokens(1).refreshToken),
  );
  await expect(client.activeRide()).rejects.toMatchObject({ status: 401 });
  expect(onSignedOut).toHaveBeenCalledTimes(1);
});

it('keeps the session, offline, when the Keychain refuses to hand over the token at boot', async () => {
  const s = server();
  const { api: client, onSignedOut } = api(
    s,
    failingSecret('get', tokens(1).refreshToken),
  );
  await expect(client.restore()).resolves.toBe('offline');
  expect(s.calls).toEqual([]);
  expect(onSignedOut).not.toHaveBeenCalled();
});

it('tells a request offline, not the Keychain’s Error, when a 401 refresh cannot read the token', async () => {
  const s = server({ status: 401 });
  const { api: client, onSignedOut } = api(
    s,
    failingSecret('get', tokens(1).refreshToken),
  );
  await expect(client.activeRide()).rejects.toEqual(new ApiError(0, null));
  expect(s.calls).toHaveLength(1);
  expect(onSignedOut).not.toHaveBeenCalled();
});

it('restores normally once the Keychain works again after refusing at boot', async () => {
  const refresh = secret(tokens(1).refreshToken);
  jest
    .spyOn(refresh.store, 'get')
    .mockRejectedValueOnce(new Error('Keychain unavailable'));
  const s = server({ status: 200, body: tokens(2) });
  const { api: client } = api(s, refresh);
  expect(await client.restore()).toBe('offline');
  expect(await client.restore()).toBe('ok');
  expect(client.accessToken()).toBe('access-2');
});

it('retries a refresh whose answer was lost with the same Idempotency-Key, so the server replays it', async () => {
  const s = server('offline', { status: 200, body: tokens(2) });
  const { api: client } = api(s, secret(tokens(1).refreshToken));
  expect(await client.restore()).toBe('offline');
  expect(await client.restore()).toBe('ok');
  expect(s.calls[0].headers[IDEMPOTENCY_KEY_HEADER]).toBe(
    s.calls[1].headers[IDEMPOTENCY_KEY_HEADER],
  );
  expect(s.calls[0].body).toEqual(s.calls[1].body);
});

it('restores a session at boot only when a refresh token is stored', async () => {
  const none = api(server());
  expect(await none.api.restore()).toBe('none');
  expect(none.api.accessToken()).toBeUndefined();
  const stored = api(
    server({ status: 200, body: tokens(2) }),
    secret(tokens(1).refreshToken),
  );
  expect(await stored.api.restore()).toBe('ok');
  expect(stored.api.accessToken()).toBe('access-2');
});

it('keeps the real status of a non-JSON error page (a proxy 502), instead of calling it offline', async () => {
  const fetch = jest.fn(async () => ({
    status: 502,
    ok: false,
    text: async () => '<html>Bad Gateway</html>',
  }));
  const client = createApi({
    baseUrl: 'http://api.test',
    fetch: fetch as unknown as typeof globalThis.fetch,
    refreshToken: secret().store,
    onSignedOut: jest.fn(),
  });
  await expect(client.activeRide()).rejects.toEqual(new ApiError(502, null));
});

it('tells boot why a session could not be restored: none stored, refused, or offline', async () => {
  expect(await api(server()).api.restore()).toBe('none');
  expect(
    await api(server('offline'), secret(tokens(1).refreshToken)).api.restore(),
  ).toBe('offline');
  expect(
    await api(
      server({ status: 401 }),
      secret(tokens(1).refreshToken),
    ).api.restore(),
  ).toBe('refused');
  expect(
    await api(
      server({ status: 200, body: tokens(2) }),
      secret(tokens(1).refreshToken),
    ).api.restore(),
  ).toBe('ok');
});

it('keeps the session when a refresh answer breaks the contract (a mangled 200), and signs out only on a refusal', async () => {
  const mangled = api(
    server({ status: 200, body: { accessToken: 1 } }),
    secret(tokens(1).refreshToken),
  );
  expect(await mangled.api.restore()).toBe('offline');
  expect([
    mangled.refresh.now(),
    mangled.onSignedOut.mock.calls.length,
  ]).toEqual([tokens(1).refreshToken, 0]);
  for (const status of [400, 401, 403, 404]) {
    const refused = api(server({ status }), secret(tokens(1).refreshToken));
    expect(await refused.api.restore()).toBe('refused');
  }
});
