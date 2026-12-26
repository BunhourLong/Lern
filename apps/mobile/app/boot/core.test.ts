import {
  DRIVER_UPDATED_EVENT,
  type DriverProfile,
  IDEMPOTENCY_KEY_HEADER,
  OFFER_UPDATED_EVENT,
  RIDE_UPDATED_EVENT,
} from '@lern/contracts';
import type { io } from 'socket.io-client';
import { rootRoute } from '../routes/root-route';
import { ApiError } from '../services/api.service';
import type { CaptureFiles } from '../services/capture-files.service';
import type { PushNative } from '../services/push.service';
import type { KeyValueStore, SecretStore } from '../services/storage.service';
import { createCore } from './core';

// Deterministic stand-in for SHA-256: depends on salt and PIN, never contains the PIN's digits as written
const fakeHash = async (salt: string, pin: string) =>
  Array.from(`${salt}:${pin}`, c => c.charCodeAt(0).toString(16)).join('');

const me = {
  id: '00000000-0000-4000-8000-0000000000d1',
  phone: '+85512345678',
  roles: ['rider', 'driver'],
};
const rideId = '00000000-0000-4000-8000-000000000001';
const otherRideId = '00000000-0000-4000-8000-000000000002';
const offerId = '00000000-0000-4000-8000-000000000003';
const rideTap = { type: 'ride', rideId, seq: '4' };
const offerTap = { type: 'offer', rideId, offerId };
const ride = (status: string, version: number) => ({
  id: rideId,
  status,
  version,
  vehicleType: 'remork',
  pickup: { lat: 11.55, lng: 104.92 },
  dropoff: { lat: 11.54, lng: 104.92 },
  fare: { amountMinor: 4000, currency: 'KHR' },
});
const offer = {
  ...ride('pending', 1),
  id: offerId,
  rideId,
  distanceM: 800,
  expiresAt: '2099-01-01T00:00:00.000Z',
};
const pair = { accessToken: 'access-2', refreshToken: 'r'.repeat(43) };
type Reply = { status: number; body?: unknown };
// query: what followed the ?, handed to the one route that takes one (GET /me/active-ride)
type Routes = Record<string, (query?: string) => Reply | Promise<Reply>>;

// A server keyed by "METHOD /path"; offline = every request fails at the network
function server(routes: Routes) {
  const calls: string[] = [];
  const state = { offline: false };
  const fetch = jest.fn(async (url: string, init: RequestInit) => {
    const [route, query] = `${init.method} ${url.replace(
      'http://api.test',
      '',
    )}`.split(/(?<=\/me\/active-ride)\?/);
    calls.push(route);
    if (state.offline || !routes[route])
      throw new TypeError('Network request failed');
    const { status, body } = await routes[route](query);
    return {
      status,
      ok: status < 300,
      text: async () => (body === undefined ? '' : JSON.stringify(body)),
    };
  });
  return { calls, state, fetch: fetch as unknown as typeof globalThis.fetch };
}
function fakeIo() {
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  const socket = {
    connected: false,
    on: (e: string, h: (...a: unknown[]) => unknown) => handlers.set(e, h),
    onAny: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(),
    timeout: () => ({ emitWithAck: async () => ({ dropped: 0 }) }),
  };
  const fire = (e: string, ...a: unknown[]) => handlers.get(e)?.(...a);
  const anyHandler = () =>
    socket.onAny.mock.calls[0][0] as (...a: unknown[]) => void;
  return {
    io: jest.fn(() => socket) as unknown as typeof io,
    socket,
    fire,
    anyHandler,
  };
}
// Notifications refused unless a test says otherwise, so other tests see no registration requests
function fakePush(overrides: Partial<PushNative> = {}) {
  const messages: (() => void)[] = [];
  const opened: ((data: unknown) => void)[] = [];
  const unsubscribeOpen = jest.fn();
  const native: PushNative = {
    platform: 'android',
    locale: () => 'en',
    requestPermission: async () => false,
    getToken: async () => 'fcm-token',
    deleteToken: jest.fn(async () => undefined),
    onTokenRefresh: () => () => undefined,
    onMessage: cb => {
      messages.push(cb);
      return () => undefined;
    },
    onNotificationOpenedApp: cb => {
      opened.push(cb);
      return unsubscribeOpen;
    },
    getInitialNotification: async () => null,
    ...overrides,
  };
  return { native, messages, opened, unsubscribeOpen };
}
// The phone's capture folder, in memory
function fakeCaptures() {
  const disk = new Map<string, string>();
  const files: CaptureFiles = {
    readManifest: () => disk.get('manifest'),
    writeManifest: json => {
      disk.set('manifest', json);
    },
    keep: slot => {
      disk.set(slot, 'bytes');
    },
    size: slot => disk.get(slot)?.length ?? 0,
    remove: slot => {
      disk.delete(slot);
    },
    discard: () => undefined,
    wipe: () => disk.clear(),
    sweepCamera: () => undefined,
    upload: jest.fn(async () => ({ status: 204, text: '' })),
  };
  return { disk, files };
}
function deps(
  s: ReturnType<typeof server>,
  f: ReturnType<typeof fakeIo>,
  refresh?: string,
  sleep: () => Promise<void> = async () => undefined,
  push: PushNative = fakePush().native,
) {
  const m = new Map<string, string>();
  // A stored token means this install existed before; a test simulating a reinstall removes the flag
  if (refresh !== undefined) m.set('install', '1');
  const kv: KeyValueStore = {
    get: k => m.get(k),
    set: (k, v) => {
      m.set(k, v);
    },
    remove: k => {
      m.delete(k);
    },
  };
  let secret = refresh;
  const refreshToken: SecretStore = {
    get: async () => secret,
    set: async v => {
      secret = v;
    },
    clear: async () => {
      secret = undefined;
    },
  };
  let storedPin: string | undefined;
  const pin: SecretStore = {
    get: async () => storedPin,
    set: async v => {
      storedPin = v;
    },
    clear: async () => {
      storedPin = undefined;
    },
  };
  const { disk, files: captures } = fakeCaptures();
  return {
    captures,
    disk,
    baseUrl: 'http://api.test',
    fetch: s.fetch,
    io: f.io,
    kv,
    deviceLocale: () => 'en-US',
    refreshToken,
    pin,
    pinHasher: {
      salt: () => 'salt',
      hash: fakeHash,
    },
    elapsed: () => 0,
    push,
    sleep,
    appVersion: '1.0',
    secret: () => secret,
    storedPin: () => storedPin,
  };
}
const settle = () =>
  new Promise<void>(resolve => setImmediate(() => resolve()));
const routes = (extra: Routes = {}) => ({
  'POST /auth/refresh': () => ({ status: 200, body: pair }),
  'GET /me': () => ({ status: 200, body: me }),
  'GET /drivers/me': () => ({
    status: 200,
    body: {
      vehicleType: 'remork',
      plate: 'PP 1',
      verification: 'verified',
      availability: 'on_trip',
    },
  }),
  'GET /me/active-ride': () => ({
    status: 200,
    body: { rider: null, driver: ride('in_progress', 4), offer: null },
  }),
  ...extra,
});

const driverApplication = { vehicleType: 'remork', plate: 'PP 1' } as const;
const pendingProfile = {
  ...driverApplication,
  verification: 'pending',
  availability: 'offline',
};
const rider = { ...me, roles: ['rider'] };

it.each([201, 409])(
  'reloads the session and driver profile after applying (HTTP %i)',
  async status => {
    let applied = false;
    const s = server(
      routes({
        'GET /me': () => ({ status: 200, body: applied ? me : rider }),
        'POST /drivers/me': () => {
          applied = true;
          return { status, body: status === 201 ? pendingProfile : undefined };
        },
        'GET /drivers/me': () => ({ status: 200, body: pendingProfile }),
      }),
    );
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();

    await core.becomeDriver(driverApplication);

    expect(s.calls.slice(-4)).toEqual([
      'POST /drivers/me',
      'POST /auth/refresh', // the new driver role travels in the access token
      'GET /me',
      'GET /drivers/me',
    ]);
    expect(core.stores.session.getState().me).toEqual(me);
    expect(core.stores.driverMode.getState()).toMatchObject({
      verification: 'pending',
      availability: 'offline',
    });
  },
);

it('rethrows an application failure and keeps the rider session', async () => {
  const s = server(
    routes({
      'GET /me': () => ({ status: 200, body: rider }),
      'POST /drivers/me': () => ({ status: 500 }),
    }),
  );
  const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
  await core.boot();
  const previous = core.stores.session.getState();

  await expect(core.becomeDriver(driverApplication)).rejects.toEqual(
    new ApiError(500, null),
  );

  expect(core.stores.session.getState()).toBe(previous);
  expect(s.calls.slice(-2)).toEqual(['GET /me', 'POST /drivers/me']);
});

it('skips the role lookup after sign-out during the driver application', async () => {
  let finish!: () => void;
  const s = server(
    routes({
      'GET /me': () => ({ status: 200, body: rider }),
      'POST /drivers/me': () =>
        new Promise(resolve => {
          finish = () => resolve({ status: 201, body: pendingProfile });
        }),
      'POST /auth/logout': () => ({ status: 204 }),
    }),
  );
  const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
  await core.boot();
  const application = core.becomeDriver(driverApplication);
  await settle();
  await core.signOut();
  const callsAtSignOut = s.calls.length;
  finish();
  await application;

  expect(core.stores.session.getState().status).toBe('signed_out');
  expect(s.calls.slice(callsAtSignOut)).not.toContain('GET /me');
});

it('does not restore a driver session after sign-out during the role lookup', async () => {
  let reply = () => Promise.resolve({ status: 200, body: rider });
  const s = server(
    routes({
      'GET /me': () => reply(),
      'POST /drivers/me': () => ({ status: 201, body: pendingProfile }),
      'POST /auth/logout': () => ({ status: 204 }),
    }),
  );
  const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
  await core.boot();
  let finish!: () => void;
  reply = () =>
    new Promise(resolve => {
      finish = () => resolve({ status: 200, body: me });
    });
  const application = core.becomeDriver(driverApplication);
  await settle();
  await core.signOut();
  finish();
  await application;

  expect(core.stores.session.getState().status).toBe('signed_out');
  expect(core.stores.driverMode.getState().verification).toBeNull();
  expect(s.calls).not.toContain('GET /drivers/me');
});

it('retries the profile load without verifying a consumed OTP again', async () => {
  let profileReady = false;
  const verify = jest
    .fn<{ status: number; body?: unknown }, []>()
    .mockReturnValueOnce({ status: 200, body: pair })
    .mockReturnValue({ status: 401 });
  const s = server(
    routes({
      'POST /auth/otp/verify': verify,
      'GET /me': () => {
        if (!profileReady) throw new TypeError('Network request failed');
        return { status: 200, body: me };
      },
    }),
  );
  const core = createCore(deps(s, fakeIo()));

  await expect(core.signIn(me.phone, '123456')).rejects.toMatchObject({
    status: 0,
  });
  profileReady = true;
  await core.signIn(me.phone, '123456');

  expect(s.calls.filter(call => call === 'GET /me')).toHaveLength(2);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(core.stores.session.getState().status).toBe('signed_in');
});

it('verifies a different phone after the first phone could not load its profile', async () => {
  let profileReady = false;
  const verify = jest
    .fn<{ status: number; body?: unknown }, []>()
    .mockReturnValueOnce({ status: 200, body: pair })
    .mockReturnValue({ status: 401 });
  const s = server(
    routes({
      'POST /auth/otp/verify': verify,
      'GET /me': () => {
        if (!profileReady) throw new TypeError('Network request failed');
        return { status: 200, body: me };
      },
    }),
  );
  const core = createCore(deps(s, fakeIo()));

  await expect(core.signIn(me.phone, '123456')).rejects.toMatchObject({
    status: 0,
  });
  profileReady = true;
  const phone = '+85598765432';
  const code = '654321';
  await expect(core.signIn(phone, code)).rejects.toMatchObject({ status: 401 });

  expect(jest.mocked(s.fetch)).toHaveBeenCalledWith(
    'http://api.test/auth/otp/verify',
    expect.objectContaining({ body: JSON.stringify({ phone, code }) }),
  );
});

it('verifies the same phone again after signing out before the profile loaded', async () => {
  let profileReady = false;
  const s = server(
    routes({
      'POST /auth/otp/verify': () => ({ status: 200, body: pair }),
      'POST /auth/logout': () => ({ status: 204 }),
      'GET /me': () => {
        if (!profileReady) throw new TypeError('Network request failed');
        return { status: 200, body: me };
      },
    }),
  );
  const core = createCore(deps(s, fakeIo()));

  await expect(core.signIn(me.phone, '123456')).rejects.toMatchObject({
    status: 0,
  });
  await core.signOut();
  expect(core.api.accessToken()).toBeUndefined();

  profileReady = true;
  await core.signIn(me.phone, '654321');
  expect(s.calls.filter(call => call === 'POST /auth/otp/verify')).toHaveLength(
    2,
  );
});

it('verifies the original phone again after storing another phone’s refresh token fails', async () => {
  let profileReady = false;
  const otherPair = { accessToken: 'other-access', refreshToken: 's'.repeat(43) };
  const verify = jest
    .fn(() => ({ status: 200, body: pair }))
    .mockReturnValueOnce({ status: 200, body: pair })
    .mockReturnValueOnce({ status: 200, body: otherPair });
  const s = server(
    routes({
      'POST /auth/otp/verify': verify,
      'GET /me': () => {
        if (!profileReady) throw new TypeError('Network request failed');
        return { status: 200, body: me };
      },
    }),
  );
  const d = deps(s, fakeIo());
  const core = createCore(d);

  await expect(core.signIn(me.phone, '123456')).rejects.toMatchObject({
    status: 0,
  });
  const storageError = new Error('Could not save refresh token');
  jest.spyOn(d.refreshToken, 'set').mockRejectedValueOnce(storageError);
  await expect(core.signIn('+85598765432', '234567')).rejects.toBe(storageError);
  expect(core.api.accessToken()).toBe(otherPair.accessToken);

  profileReady = true;
  await core.signIn(me.phone, '345678');
  expect(verify).toHaveBeenCalledTimes(3);
  expect(core.api.accessToken()).toBe(pair.accessToken);
});

it('boots from a stored refresh token: session, driver availability, then the snapshot on connect', async () => {
  const s = server(routes());
  const f = fakeIo();
  const core = createCore(deps(s, f, 'r'.repeat(43)));
  await core.boot();
  expect(core.stores.session.getState()).toMatchObject({
    status: 'signed_in',
    me,
  });
  expect(core.stores.driverMode.getState().availability).toBe('on_trip');
  expect(core.stores.driverMode.getState().verification).toBe('verified');

  f.fire('connect');
  await settle();
  expect(core.stores.activeRide.getState().driver).toEqual(
    ride('in_progress', 4),
  );
  f.fire(RIDE_UPDATED_EVENT, ride('driver_arrived', 3)); // late: older than the snapshot
  expect(core.stores.activeRide.getState().driver?.version).toBe(4);
});

it('boots signed out without a stored refresh token, and never opens a socket', async () => {
  const f = fakeIo();
  const core = createCore(deps(server(routes()), f));
  await core.boot();
  expect(core.stores.session.getState().status).toBe('signed_out');
  expect(f.io).not.toHaveBeenCalled();
});

it('drops a stored refresh token when the install flag is missing, as after a reinstall', async () => {
  const s = server(routes());
  const f = fakeIo();
  const d = deps(s, f, 'r'.repeat(43));
  d.kv.remove('install'); // MMKV was wiped by the uninstall; the Keychain token survived it
  const core = createCore(d);
  await core.boot();
  expect(core.stores.session.getState().status).toBe('signed_out');
  expect(d.secret()).toBeUndefined();
  expect(d.kv.get('install')).toBe('1');
  expect(f.io).not.toHaveBeenCalled();
});

it('sets the install flag only after the stale token is gone, so a crash in between retries next boot', async () => {
  const s = server(routes());
  const f = fakeIo();
  const d = deps(s, f, 'r'.repeat(43));
  d.kv.remove('install'); // MMKV was wiped by the uninstall; the Keychain token survived it
  const clear = d.refreshToken.clear;
  let crash = true;
  d.refreshToken.clear = async () => {
    if (crash) {
      crash = false;
      throw new Error('killed before the clear finished'); // the app dies inside the check
    }
    await clear();
  };
  const core = createCore(d);
  await expect(core.boot()).rejects.toThrow('killed before the clear finished');
  expect(d.kv.get('install')).toBeUndefined(); // the flag must not precede the clear
  await core.boot();
  expect(d.secret()).toBeUndefined();
  expect(core.stores.session.getState().status).toBe('signed_out');
  expect(f.io).not.toHaveBeenCalled();
});

it('keeps the stored refresh token when the install flag is present', async () => {
  const s = server(routes());
  const f = fakeIo();
  const d = deps(s, f, 'r'.repeat(43));
  const core = createCore(d);
  await core.boot();
  expect(core.stores.session.getState()).toMatchObject({
    status: 'signed_in',
    me,
  });
  expect(d.secret()).toBe(pair.refreshToken);
});

it('sets the install flag on a fresh install with no stored token', async () => {
  const f = fakeIo();
  const d = deps(server(routes()), f);
  const core = createCore(d);
  await core.boot();
  expect(core.stores.session.getState().status).toBe('signed_out');
  expect(d.kv.get('install')).toBe('1');
});

it('queues a trip step while offline and sends it once the socket is back', async () => {
  let answered = 0;
  const s = server(
    routes({
      [`POST /rides/${rideId}/complete`]: () => {
        answered++;
        return { status: 200, body: ride('completed', 5) };
      },
    }),
  );
  const f = fakeIo();
  const core = createCore(deps(s, f, 'r'.repeat(43)));
  await core.boot();
  s.state.offline = true;
  await core.step(rideId, 'complete');
  expect([answered, core.queue.pending().steps.length]).toEqual([0, 1]);

  s.state.offline = false;
  f.fire('connect');
  await settle();
  await settle();
  expect([answered, core.queue.pending().steps.length]).toEqual([1, 0]);
  expect(core.stores.activeRide.getState().driver).toEqual(
    ride('completed', 5),
  );
});

it('queues a position the socket could not deliver and uploads it over HTTP later', async () => {
  const s = server(
    routes({
      'POST /drivers/me/locations': () => ({
        status: 200,
        body: { dropped: 0 },
      }),
    }),
  );
  const f = fakeIo();
  const core = createCore(deps(s, f, 'r'.repeat(43)));
  await core.boot();
  const point = {
    lat: 11.55,
    lng: 104.92,
    recordedAt: '2026-11-01T10:00:00.000Z',
  };
  await core.reportPosition(point); // socket not connected
  expect(core.stores.driverMode.getState().position).toEqual(point);
  expect(core.queue.pending().points).toBe(1);
  await core.queue.flush();
  expect(s.calls).toContain('POST /drivers/me/locations');
  expect(core.queue.pending().points).toBe(0);
});

it('updates the driver position when the socket delivers it', async () => {
  const f = fakeIo();
  const core = createCore(deps(server(routes()), f, 'r'.repeat(43)));
  await core.boot();
  f.socket.connected = true;
  const point = { lat: 11.55, lng: 104.92, recordedAt: '2026-11-21T10:00:00Z' };
  await core.reportPosition(point);
  expect(core.stores.driverMode.getState().position).toEqual(point);
  expect(core.queue.pending().points).toBe(0);
});

it('drops a pending location acknowledgement after sign-out', async () => {
  const f = fakeIo();
  const core = createCore(deps(server(routes()), f, 'r'.repeat(43)));
  await core.boot();
  f.socket.connected = true;
  let refuse!: (cause: Error) => void;
  jest.spyOn(f.socket, 'timeout').mockReturnValueOnce({
    emitWithAck: () =>
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
  });
  const report = core.reportPosition({
    lat: 11.55,
    lng: 104.92,
    recordedAt: '2026-11-21T10:00:00Z',
  });
  await core.signOut();
  refuse(new Error('disconnected while sending location'));
  await report;
  expect(core.stores.driverMode.getState().position).toBeNull();
  expect(core.queue.pending().points).toBe(0);
});

it('signs out completely: secret, stores, queue and socket', async () => {
  const s = server(routes());
  const f = fakeIo();
  const d = deps(s, f, 'r'.repeat(43));
  const core = createCore(d);
  await core.boot();
  f.fire('connect');
  await settle();
  await core.reportPosition({
    lat: 11.55,
    lng: 104.92,
    recordedAt: '2026-11-01T10:00:00.000Z',
  });
  core.stores.driverMode.setState({ locationPermission: 'foreground' });

  expect(core.stores.driverMode.getState().position).not.toBeNull();
  const callsAtSignOut = s.calls.length;
  await core.signOut();

  expect(s.calls.slice(callsAtSignOut)).not.toContain('GET /drivers/me');
  expect(s.calls).toContain('POST /auth/logout');
  expect(d.secret()).toBeUndefined();
  expect(core.stores.session.getState().status).toBe('signed_out');
  expect(core.stores.activeRide.getState().driver).toBeNull();
  expect(core.stores.driverMode.getState().availability).toBeNull();
  expect(core.stores.driverMode.getState().verification).toBeNull();
  expect(core.stores.driverMode.getState().locationPermission).toBeNull();
  expect(core.stores.driverMode.getState().position).toBeNull();
  expect(core.queue.pending().points).toBe(0);
  expect(f.socket.disconnect).toHaveBeenCalled();
});

it('reports the socket as connected only while it is, and not after sign-out', async () => {
  const s = server(routes());
  const f = fakeIo();
  const core = createCore(deps(s, f, 'r'.repeat(43)));
  await core.boot();
  const connected = () => core.stores.connection.getState().connected;
  expect(connected()).toBe(false); // booted, but the socket has not connected yet
  f.fire('connect');
  expect(connected()).toBe(true);
  f.fire('disconnect', 'transport close');
  expect(connected()).toBe(false);
  f.fire('connect'); // back after the drop
  expect(connected()).toBe(true);
  await settle();
  await core.signOut();
  expect(connected()).toBe(false);
});

it('logs raw socket events, and sign-out empties the log', async () => {
  const f = fakeIo();
  const core = createCore(deps(server(routes()), f, 'r'.repeat(43)));
  await core.boot();
  f.anyHandler()('ride.updated', { id: 'x' });
  expect(core.stores.rawEvents.getState().events[0]).toMatchObject({
    event: 'ride.updated',
    payload: { id: 'x' },
  });
  await core.signOut();
  expect(core.stores.rawEvents.getState().events).toEqual([]);
});

it('keeps the language override on sign-out', async () => {
  const s = server(routes({ 'POST /auth/logout': () => ({ status: 204 }) }));
  const d = deps(s, fakeIo(), pair.refreshToken);
  const core = createCore(d);
  await core.boot();
  core.stores.language.getState().setOverride('km');

  await core.signOut();

  expect(s.calls).toContain('POST /auth/logout');
  expect(core.stores.language.getState()).toMatchObject({
    language: 'km',
    override: 'km',
  });
  expect(d.kv.get('language')).toBe('km');
});

it('closes the previous socket when a session starts again, so none outlives sign-out', async () => {
  const first = fakeIo();
  const second = fakeIo();
  const d = deps(server(routes()), first, 'r'.repeat(43));
  const core = createCore({
    ...d,
    io: jest
      .fn()
      .mockReturnValueOnce(first.socket)
      .mockReturnValueOnce(second.socket) as unknown as typeof io,
  });
  await core.boot();
  await core.boot(); // starts the session again, as a second Verify does
  expect(first.socket.disconnect).toHaveBeenCalledTimes(1);
  await core.signOut();
  expect(second.socket.disconnect).toHaveBeenCalledTimes(1);
});

it('stays restoring while booting offline, keeps the session, and finishes once the network is back', async () => {
  const s = server(routes());
  s.state.offline = true;
  const f = fakeIo();
  const waits: (() => void)[] = [];
  const d = deps(
    s,
    f,
    'r'.repeat(43),
    () => new Promise<void>(resolve => waits.push(resolve)),
  );
  const core = createCore(d);
  const booting = core.boot();
  await settle();
  expect([core.stores.session.getState().status, waits.length]).toEqual([
    'restoring',
    1,
  ]); // waiting to retry
  waits[0]();
  await settle();
  expect([core.stores.session.getState().status, waits.length]).toEqual([
    'restoring',
    2,
  ]); // still offline
  s.state.offline = false;
  waits[1]();
  await booting;
  expect(core.stores.session.getState()).toMatchObject({
    status: 'signed_in',
    me,
  });
  expect(d.secret()).toBe(pair.refreshToken);
  expect(f.io).toHaveBeenCalledTimes(1);
});

describe('session cache', () => {
  const cacheKey = 'session-cache.v1';
  const cachedDriver = JSON.stringify({ me, verification: 'verified' });

  function restart(d: ReturnType<typeof deps>) {
    let retry!: () => void;
    const core = createCore({
      ...d,
      io: fakeIo().io,
      sleep: () => new Promise<void>(resolve => (retry = resolve)),
    });
    return { core, retry: () => retry() };
  }

  it('opens Driver Home offline, then applies fresh account data and keeps the queued step', async () => {
    const freshMe = { ...me, phone: '+85598765432' };
    const freshProfile = { ...pendingProfile, verification: 'suspended' };
    let fresh = false;
    const s = server(
      routes({
        'POST /auth/otp/verify': () => ({ status: 200, body: pair }),
        'GET /me': () => ({ status: 200, body: fresh ? freshMe : me }),
        'GET /drivers/me': () => ({
          status: 200,
          body: fresh
            ? freshProfile
            : {
                ...pendingProfile,
                verification: 'verified',
                availability: 'on_trip',
              },
        }),
      }),
    );
    const d = deps(s, fakeIo());
    const first = createCore(d);
    await first.boot();
    await first.signIn(me.phone, '123456');
    s.state.offline = true;
    await first.step(rideId, 'complete');
    const queued = first.queue.pending().steps;
    expect(queued).toHaveLength(1);

    const { core, retry } = restart(d);
    const booting = core.boot();
    await settle();

    const { session, driverMode, appConfig, connection } = core.stores;
    expect(session.getState()).toMatchObject({ status: 'signed_in', me });
    expect(driverMode.getState()).toMatchObject({
      verification: 'verified',
      availability: null,
    });
    expect(rootRoute(session.getState(), appConfig.getState().gate)).toBe(
      'driver',
    );
    expect(connection.getState().connected).toBe(false);
    expect(JSON.parse(d.kv.get(cacheKey)!)).toEqual({
      me,
      verification: 'verified',
    });

    fresh = true;
    s.state.offline = false;
    retry();
    await booting;

    expect(session.getState().me).toEqual(freshMe);
    expect(driverMode.getState()).toMatchObject({
      verification: 'suspended',
      availability: 'offline',
    });
    expect(core.queue.pending().steps).toEqual(queued);
    expect(JSON.parse(d.kv.get(cacheKey)!)).toEqual({
      me: freshMe,
      verification: 'suspended',
    });
  });

  it('leaves cached availability and verification alone on foreground before boot retries', async () => {
    let restored = false;
    const s = server(
      routes({
        'POST /auth/refresh': () => {
          restored = true;
          return { status: 200, body: pair };
        },
        'GET /drivers/me': () =>
          restored
            ? {
                status: 200,
                body: { ...pendingProfile, availability: 'on_trip' },
              }
            : { status: 401 },
      }),
    );
    const d = deps(s, fakeIo(), pair.refreshToken);
    d.kv.set(cacheKey, cachedDriver);
    s.state.offline = true;
    const { core, retry } = restart(d);
    const booting = core.boot();
    await settle();
    const { session, driverMode } = core.stores;
    expect(session.getState()).toMatchObject({ status: 'signed_in', me });

    s.state.offline = false;
    await core.refreshAvailability();

    expect({
      ...driverMode.getState(),
      cache: d.kv.get(cacheKey),
    }).toMatchObject({
      availability: null,
      verification: 'verified',
      cache: cachedDriver,
    });
    expect(s.calls).not.toContain('GET /drivers/me');

    retry();
    await booting;
    expect(driverMode.getState()).toMatchObject({
      availability: 'on_trip',
      verification: 'pending',
    });
  });

  it('opens Rider Home for a cached rider while offline', async () => {
    const s = server(
      routes({ 'GET /me': () => ({ status: 200, body: rider }) }),
    );
    const d = deps(s, fakeIo(), pair.refreshToken);
    await createCore(d).boot();
    s.state.offline = true;
    const { core } = restart(d);
    await Promise.race([core.boot(), settle()]);

    const { session, appConfig } = core.stores;
    expect(session.getState()).toMatchObject({
      status: 'signed_in',
      me: rider,
    });
    expect(rootRoute(session.getState(), appConfig.getState().gate)).toBe(
      'rider',
    );
    expect(JSON.parse(d.kv.get(cacheKey)!)).toEqual({
      me: rider,
      verification: null,
    });
  });

  it('keeps a cold notification tap until the cached session is confirmed', async () => {
    const s = server(routes());
    const push = fakePush({ getInitialNotification: async () => rideTap });
    const d = deps(s, fakeIo(), pair.refreshToken, undefined, push.native);
    d.kv.set(cacheKey, cachedDriver);
    s.state.offline = true;
    const { core, retry } = restart(d);
    const booting = core.boot();
    await settle();

    expect(s.calls).not.toContain('GET /me/active-ride');
    s.state.offline = false;
    retry();
    await booting;
    await settle();

    expect(core.stores.notification.getState()).toEqual({
      type: 'ride',
      id: rideId,
      status: 'in_progress',
    });
  });

  it('clears the cached account before starting a different account from the stored token', async () => {
    const otherUser = {
      ...me,
      id: '00000000-0000-4000-8000-0000000000d2',
      phone: '+85598765432',
    };
    let answerProfile!: () => void;
    const s = server(
      routes({
        'GET /me': () => ({ status: 200, body: otherUser }),
        'GET /drivers/me': () =>
          new Promise<Reply>(resolve => {
            answerProfile = () => resolve({ status: 200, body: pendingProfile });
          }),
      }),
    );
    const push = fakePush({ getInitialNotification: async () => rideTap });
    const d = deps(s, fakeIo(), pair.refreshToken, undefined, push.native);
    d.kv.set(cacheKey, cachedDriver);
    s.state.offline = true;
    const { core, retry } = restart(d);
    const booting = core.boot();
    await settle();
    const { session, driverMode, notification } = core.stores;
    expect(session.getState()).toMatchObject({ status: 'signed_in', me });
    expect(driverMode.getState().verification).toBe('verified');

    s.state.offline = false;
    retry();
    await settle();
    const whileLoadingProfile = {
      session: session.getState(),
      driverMode: driverMode.getState(),
      cache: d.kv.get(cacheKey),
    };
    answerProfile();
    await booting;
    await settle();

    expect(whileLoadingProfile).toMatchObject({
      session: { status: 'signed_out', me: null },
      driverMode: { availability: null, verification: null },
      cache: undefined,
    });
    expect(session.getState()).toMatchObject({
      status: 'signed_in',
      me: otherUser,
    });
    expect(driverMode.getState()).toMatchObject({
      availability: 'offline',
      verification: 'pending',
    });
    expect(JSON.parse(d.kv.get(cacheKey) ?? 'null')).toEqual({
      me: otherUser,
      verification: 'pending',
    });
    expect(s.calls).not.toContain('GET /me/active-ride');
    expect(notification.getState()).toBeNull();
  });

  it('clears the cache on sign-out even if Keychain leaves a token for the next offline boot', async () => {
    const s = server(routes());
    const d = deps(s, fakeIo(), pair.refreshToken);
    const first = createCore(d);
    await first.boot();
    d.kv.set(cacheKey, cachedDriver);
    jest
      .spyOn(d.refreshToken, 'clear')
      .mockRejectedValueOnce(new Error('Keychain'));
    s.state.offline = true;

    await first.signOut();
    expect(d.kv.get(cacheKey)).toBeUndefined();
    const { core } = restart(d);
    await Promise.race([core.boot(), settle()]);

    expect(core.stores.session.getState()).toMatchObject({
      status: 'restoring',
      me: null,
    });
  });

  it('keeps the cache cleared when a boot response arrives after sign-out', async () => {
    let answerMe!: () => void;
    const s = server(
      routes({
        'GET /me': () =>
          new Promise<Reply>(resolve => {
            answerMe = () => resolve({ status: 200, body: me });
          }),
      }),
    );
    const d = deps(s, fakeIo(), pair.refreshToken);
    d.kv.set(cacheKey, cachedDriver);
    const core = createCore(d);
    const booting = core.boot();
    await settle();

    await core.signOut();
    answerMe();
    await booting;

    expect(core.stores.session.getState().status).toBe('signed_out');
    expect(d.kv.get(cacheKey)).toBeUndefined();
  });

  it('discards an availability refresh that finishes after sign-out', async () => {
    let reply = async () => ({ status: 200, body: pendingProfile });
    const s = server(routes({ 'GET /drivers/me': () => reply() }));
    const d = deps(s, fakeIo(), pair.refreshToken);
    const core = createCore(d);
    await core.boot();
    expect(d.kv.get(cacheKey)).toBeDefined();

    let answerProfile!: () => void;
    reply = () =>
      new Promise(resolve => {
        answerProfile = () =>
          resolve({
            status: 200,
            body: {
              ...pendingProfile,
              availability: 'on_trip',
              verification: 'verified',
            },
          });
      });
    const refresh = core.refreshAvailability();
    await settle();
    await core.signOut();
    const { driverMode } = core.stores;
    const signedOutMode = driverMode.getState();
    expect(d.kv.get(cacheKey)).toBeUndefined();

    answerProfile();
    await refresh;

    expect({
      driverMode: driverMode.getState(),
      cache: d.kv.get(cacheKey),
    }).toEqual({ driverMode: signedOutMode, cache: undefined });
  });

  it.each(['at boot', 'while signed in'] as const)(
    'clears the cache after a refused refresh %s',
    async when => {
      let refused = when === 'at boot';
      const s = server(
        routes({
          'POST /auth/refresh': () =>
            refused ? { status: 401 } : { status: 200, body: pair },
        }),
      );
      const d = deps(s, fakeIo(), pair.refreshToken);
      d.kv.set(cacheKey, cachedDriver);
      const core = createCore(d);
      await core.boot();
      if (when === 'while signed in') {
        refused = true;
        expect(await core.api.restore()).toBe('refused');
      }

      expect(core.stores.session.getState()).toMatchObject({
        status: 'signed_out',
        me: null,
      });
      expect(d.kv.get(cacheKey)).toBeUndefined();
    },
  );

  it('clears a leftover cache when boot finds no refresh token', async () => {
    const d = deps(server(routes()), fakeIo(), pair.refreshToken);
    await d.refreshToken.clear();
    d.kv.set(cacheKey, cachedDriver);
    const core = createCore(d);
    await core.boot();

    expect(core.stores.session.getState()).toMatchObject({
      status: 'signed_out',
      me: null,
    });
    expect(core.stores.driverMode.getState().verification).toBeNull();
    expect(d.kv.get(cacheKey)).toBeUndefined();
  });

  it.each([
    ['bad JSON', '{'],
    [
      'invalid account',
      JSON.stringify({ me: { id: me.id }, verification: 'verified' }),
    ],
    ['invalid verification', JSON.stringify({ me, verification: 'unknown' })],
  ])(
    'discards a cache with %s and stays restoring offline',
    async (_, value) => {
      const s = server(routes());
      s.state.offline = true;
      const d = deps(s, fakeIo(), pair.refreshToken);
      d.kv.set(cacheKey, value);
      const { core } = restart(d);
      await Promise.race([core.boot(), settle()]);

      expect(core.stores.session.getState()).toMatchObject({
        status: 'restoring',
        me: null,
      });
      expect(d.kv.get(cacheKey)).toBeUndefined();
    },
  );

  it('locks the app before exposing the cached session when booting offline', async () => {
    const s = server(routes());
    const d = deps(s, fakeIo(), pair.refreshToken);
    const first = createCore(d);
    await first.boot();
    await first.enableLock('123456');
    d.kv.set(cacheKey, cachedDriver);
    s.state.offline = true;
    const { core } = restart(d);
    const { session, security } = core.stores;
    const lockedAtSignIn: boolean[] = [];
    session.subscribe(state => {
      if (state.status === 'signed_in')
        lockedAtSignIn.push(security.getState().locked);
    });
    await Promise.race([core.boot(), settle()]);

    expect(lockedAtSignIn).toEqual([true]);
  });

  it('caches the new roles and verification after a rider becomes a driver', async () => {
    let applied = false;
    const s = server(
      routes({
        'GET /me': () => ({ status: 200, body: applied ? me : rider }),
        'POST /drivers/me': () => {
          applied = true;
          return { status: 201, body: pendingProfile };
        },
        'GET /drivers/me': () => ({ status: 200, body: pendingProfile }),
      }),
    );
    const d = deps(s, fakeIo(), pair.refreshToken);
    const core = createCore(d);
    await core.boot();
    await core.becomeDriver(driverApplication);

    expect(JSON.parse(d.kv.get(cacheKey) ?? 'null')).toEqual({
      me,
      verification: 'pending',
    });
  });

  it('uses the verification learned on socket connect on the next offline boot', async () => {
    let verification = 'pending';
    const s = server(
      routes({
        'GET /drivers/me': () => ({
          status: 200,
          body: { ...pendingProfile, verification },
        }),
      }),
    );
    const socket = fakeIo();
    const d = deps(s, socket, pair.refreshToken);
    const first = createCore(d);
    await first.boot();
    expect(first.stores.driverMode.getState().verification).toBe('pending');
    verification = 'verified';
    socket.fire('connect');
    await settle();
    expect(first.stores.driverMode.getState().verification).toBe('verified');

    s.state.offline = true;
    const { core } = restart(d);
    await Promise.race([core.boot(), settle()]);

    expect(core.stores.driverMode.getState().verification).toBe('verified');
  });
});

it('forwards a booking retry key in the POST /rides header', async () => {
  const s = server(
    routes({
      'POST /rides': () => ({ status: 201, body: ride('searching', 1) }),
    }),
  );
  const core = createCore(deps(s, fakeIo(), pair.refreshToken));
  await core.boot();
  const key = '00000000-0000-4000-8000-0000000000bb';
  await core.book('00000000-0000-4000-8000-0000000000aa', key);
  expect(s.fetch).toHaveBeenCalledWith(
    'http://api.test/rides',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ [IDEMPOTENCY_KEY_HEADER]: key }),
    }),
  );
});

it('drops a command answer that arrives after sign-out, so the next user never sees it', async () => {
  let answer!: () => void;
  const s = server(
    routes({
      'POST /rides': () => ({ status: 201, body: ride('searching', 1) }),
    }),
  );
  const realFetch = s.fetch;
  const core = createCore({
    ...deps(s, fakeIo(), 'r'.repeat(43)),
    fetch: (async (url: string, init: RequestInit) => {
      if (init.method === 'POST' && url.endsWith('/rides'))
        await new Promise<void>(resolve => (answer = resolve));
      return realFetch(url, init);
    }) as typeof fetch,
  });
  await core.boot();
  const booking = core.book('00000000-0000-4000-8000-0000000000aa');
  await settle();
  await core.signOut();
  answer();
  await booking;
  expect(core.stores.activeRide.getState().rider).toBeNull();
});

it('retries only /me (not the refresh) when the server fails it at boot, also on a 5xx', async () => {
  let meCalls = 0;
  const s = server(
    routes({
      'GET /me': () =>
        ++meCalls === 1 ? { status: 503 } : { status: 200, body: me },
    }),
  );
  const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
  await core.boot();
  expect(core.stores.session.getState().status).toBe('signed_in');
  expect(s.calls.filter(c => c === 'POST /auth/refresh')).toHaveLength(1);
});

const androidStoreUrl =
  'https://play.google.com/store/apps/details?id=com.lern';

describe('app config', () => {
  const config = (maintenance = false) => ({
    maintenance,
    ios: null,
    android: { minVersion: '9.0', storeUrl: androidStoreUrl },
    khrPerUsd: 4000,
  });

  it('keeps the riel-per-dollar rate for the approximate USD display', async () => {
    const s = server(
      routes({ 'GET /app-config': () => ({ status: 200, body: config() }) }),
    );
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();
    await settle();
    expect(core.stores.appConfig.getState().khrPerUsd).toBe(4000);
  });

  it('leaves the rate unknown when /app-config is unreachable', async () => {
    const s = server(routes()); // no route: the request fails at the network
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();
    await settle();
    expect(core.stores.appConfig.getState().khrPerUsd).toBeNull();
  });

  it('asks for an update when the app is below the platform minimum', async () => {
    const s = server(
      routes({ 'GET /app-config': () => ({ status: 200, body: config() }) }),
    );
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();
    await settle();
    expect(core.stores.appConfig.getState().gate).toEqual({
      status: 'update_required',
      storeUrl: androidStoreUrl,
    });
  });

  it('goes into maintenance when the config says so', async () => {
    const s = server(
      routes({
        'GET /app-config': () => ({ status: 200, body: config(true) }),
      }),
    );
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();
    await settle();
    expect(core.stores.appConfig.getState().gate).toEqual({
      status: 'maintenance',
    });
  });

  it('stays ok when /app-config is unreachable, and the session still boots', async () => {
    const s = server(routes()); // no route: the request fails at the network
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();
    await settle();
    expect(core.stores.appConfig.getState().gate).toEqual({ status: 'ok' });
    expect(core.stores.session.getState().status).toBe('signed_in');
  });

  it('stays ok when /app-config answers a body the contract rejects', async () => {
    const s = server(
      routes({
        'GET /app-config': () => ({
          status: 200,
          body: { maintenance: 'yes', ios: null, android: null },
        }),
      }),
    );
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();
    await settle();
    expect(core.stores.appConfig.getState().gate).toEqual({ status: 'ok' });
  });

  it('does not wait for /app-config before restoring the session', async () => {
    const s = server(routes());
    const realFetch = s.fetch;
    let answer!: () => void;
    const core = createCore({
      ...deps(s, fakeIo(), 'r'.repeat(43)),
      fetch: (async (url: string, init: RequestInit) => {
        if (init.method === 'GET' && url.endsWith('/app-config'))
          await new Promise<void>(resolve => (answer = resolve)); // no answer until the test allows one
        return realFetch(url, init);
      }) as typeof fetch,
    });
    await core.boot();
    expect(core.stores.session.getState().status).toBe('signed_in');
    expect(core.stores.appConfig.getState().gate).toBeNull();
    answer(); // only now does /app-config answer; before this boot had already resolved
    await settle();
  });

  it('keeps the gate on sign-out: it is not per user', async () => {
    const s = server(
      routes({
        'GET /app-config': () => ({ status: 200, body: config(true) }),
        'POST /auth/logout': () => ({ status: 204 }),
      }),
    );
    const core = createCore(deps(s, fakeIo(), 'r'.repeat(43)));
    await core.boot();
    await settle();
    expect(core.stores.appConfig.getState().gate).toEqual({
      status: 'maintenance',
    });

    await core.signOut();
    await settle();

    expect(core.stores.appConfig.getState().gate).toEqual({
      status: 'maintenance',
    });
    expect(core.stores.session.getState().status).toBe('signed_out');
  });
});

describe('push', () => {
  const registered = { 'PUT /me/device-token': () => ({ status: 204 }) };
  const count = (calls: string[], route: string) =>
    calls.filter(c => c === route).length;
  const allowed = (overrides: Partial<PushNative> = {}) =>
    fakePush({ requestPermission: async () => true, ...overrides });
  const nap = async () => undefined;
  const active = 'GET /me/active-ride';
  const details = `GET /rides/${rideId}`;
  const emptyRides = { rider: null, driver: null, offer: null };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => (resolve = done));
    return { promise, resolve };
  }

  async function bootPush(extra: Routes = {}, overrides: Partial<PushNative> = {}) {
    const s = server(routes(extra));
    const push = fakePush(overrides);
    const socket = fakeIo();
    const core = createCore(deps(s, socket, pair.refreshToken, nap, push.native));
    await core.boot();
    await settle();
    return { core, push, s, socket, open: push.opened[0] };
  }

  it('refreshes a cold notification tap before the socket connects', async () => {
    const config = deferred<Reply>();
    const { core, s } = await bootPush(
      { 'GET /app-config': () => config.promise },
      { getInitialNotification: async () => rideTap },
    );
    expect(s.calls).not.toContain(active);
    config.resolve({
      status: 200,
      body: { maintenance: false, khrPerUsd: 4000, ios: null, android: null },
    });
    await settle();

    expect(count(s.calls, active)).toBe(1);
    expect(s.calls).not.toContain(details);
    expect(core.stores.notification.getState()).toEqual({
      type: 'ride',
      id: rideId,
      status: 'in_progress',
    });
  });

  it('opens only the pending offer with both tapped ids after a warm refresh', async () => {
    let held: typeof offer | null = offer;
    const { core, open, s } = await bootPush({
      [active]: () => ({ status: 200, body: { ...emptyRides, offer: held } }),
    });
    for (const tap of [
      { ...offerTap, offerId: otherRideId },
      { ...offerTap, rideId: otherRideId },
    ]) {
      open(tap);
      await settle();
      expect(core.stores.notification.getState()).toBeNull();
    }
    // The device clock is fast. The database clock determines whether the offer is still pending.
    const phoneClock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(offer.expiresAt) + 60_000);
    try {
      open(offerTap);
      await settle();
    } finally {
      phoneClock.mockRestore();
    }
    expect(core.stores.notification.getState()).toEqual({
      type: 'offer',
      id: offerId,
    });

    held = null; // the server stops returning expired offers
    open(offerTap);
    await settle();
    expect(core.stores.notification.getState()).toBeNull();
    expect(count(s.calls, active)).toBe(4);
    expect(s.calls).not.toContain(details);
  });

  it('does not open an offer for a rider-only session', async () => {
    const { core, open } = await bootPush({
      'GET /me': () => ({ status: 200, body: { ...me, roles: ['rider'] } }),
      [active]: () => ({ status: 200, body: { ...emptyRides, offer } }),
    });
    open(offerTap);
    await settle();
    expect(core.stores.notification.getState()).toBeNull();
  });

  it('opens a cancelled ride absent from the snapshot using its participant read', async () => {
    const { core, open, s } = await bootPush({
      [active]: () => ({ status: 200, body: emptyRides }),
      [details]: () => ({ status: 200, body: ride('cancelled', 5) }),
    });
    open(rideTap);
    await settle();
    expect(s.calls.slice(-2)).toEqual([active, details]);
    expect(core.stores.notification.getState()).toEqual({
      type: 'ride',
      id: rideId,
      status: 'cancelled',
    });
    expect(core.stores.activeRide.getState().rider).toBeNull();
    expect(core.stores.activeRide.getState().driver).toBeNull();
  });

  it.each<Reply>([
    { status: 404 },
    { status: 200, body: { ...ride('cancelled', 5), id: otherRideId } },
    { status: 200, body: ride('driver_arrived', 3) },
  ])(
    'discards an unavailable, mismatched or older ride response (%j)',
    async reply => {
      const { core, open, s } = await bootPush({
        [active]: () => ({ status: 200, body: emptyRides }),
        [details]: () => reply,
      });
      open(rideTap);
      await settle();
      expect(s.calls.slice(-2)).toEqual([active, details]);
      expect(core.stores.notification.getState()).toBeNull();
    },
  );

  it('ignores malformed taps and refuses a warm open when the refresh fails', async () => {
    const { core, open, s } = await bootPush();
    open(rideTap);
    await settle();
    expect(core.stores.activeRide.getState().driver?.id).toBe(rideId);
    for (const tap of [
      { ...rideTap, seq: 4 },
      { ...rideTap, seq: '1e1' },
      { ...rideTap, rideId: '../me' },
      { ...offerTap, offerId: undefined },
    ]) {
      open(tap);
      await settle();
      expect(core.stores.notification.getState()).toBeNull();
    }
    expect(count(s.calls, active)).toBe(1);

    s.state.offline = true;
    open(rideTap);
    await settle();
    expect(count(s.calls, active)).toBe(2);
    expect(s.calls).not.toContain(details);
    expect(core.stores.activeRide.getState().driver?.id).toBe(rideId);
    expect(core.stores.notification.getState()).toBeNull();
  });

  it('keeps a newer warm tap when an older ride read and the cold message finish later', async () => {
    const oldRide = deferred<Reply>();
    const initial = deferred<unknown>();
    const { core, open, s } = await bootPush(
      {
        [active]: () => ({
          status: 200,
          body: {
            ...emptyRides,
            rider: { ...ride('driver_arrived', 4), id: otherRideId },
          },
        }),
        [details]: () => oldRide.promise,
      },
      { getInitialNotification: () => initial.promise },
    );
    open(rideTap);
    await settle();
    expect(s.calls).toContain(details);
    open({ ...rideTap, rideId: otherRideId });
    await settle();
    const target = { type: 'ride', id: otherRideId, status: 'driver_arrived' };
    expect(core.stores.notification.getState()).toEqual(target);

    oldRide.resolve({ status: 200, body: ride('cancelled', 5) });
    initial.resolve(rideTap);
    await settle();
    expect(count(s.calls, active)).toBe(2);
    expect(core.stores.notification.getState()).toEqual(target);
  });

  it.each(['maintenance', 'update_required', 'sign_out'] as const)(
    'drops an in-flight tap when %s intervenes and does not replay it',
    async gate => {
      const snapshot = deferred<Reply>();
      const { core, open, s } = await bootPush({
        [active]: () => snapshot.promise,
        'POST /auth/otp/verify': () => ({ status: 200, body: pair }),
      });
      open(rideTap);
      await settle();
      expect(s.calls).toContain(active);
      if (gate === 'sign_out') {
        await core.signOut();
        open(rideTap); // a notification still in the tray while signed out
        await core.signIn(me.phone, '000000');
      } else {
        core.stores.appConfig.getState().setGate(
          gate === 'maintenance'
            ? { status: gate }
            : { status: gate, storeUrl: 'https://example.com/lern' },
        );
        open(rideTap);
        core.stores.appConfig.getState().setGate({ status: 'ok' });
      }
      snapshot.resolve({ status: 200, body: { ...emptyRides, driver: ride('driver_arrived', 4) } });
      await settle();
      expect(core.stores.activeRide.getState().driver).toBeNull();
      expect(count(s.calls, active)).toBe(1);
      expect(s.calls).not.toContain(details);
      expect(core.stores.notification.getState()).toBeNull();
    },
  );

  it('removes the native open listener and ignores a late initial notification on app cleanup', async () => {
    const initial = deferred<unknown>();
    const { core, open, push, s } = await bootPush(
      {},
      { getInitialNotification: () => initial.promise },
    );
    core.stopListeningForPush();
    expect(push.unsubscribeOpen).toHaveBeenCalledTimes(1);
    open(rideTap);
    initial.resolve(rideTap);
    await settle();
    expect(s.calls).not.toContain(active);
    expect(core.stores.notification.getState()).toBeNull();
  });

  it('registers the phone once connected, not again on a reconnect', async () => {
    const s = server(routes(registered));
    const f = fakeIo();
    const core = createCore(deps(s, f, 'r'.repeat(43), nap, allowed().native));
    await core.boot();
    expect(count(s.calls, 'PUT /me/device-token')).toBe(0);
    f.fire('connect');
    await settle();
    f.fire('connect');
    await settle();
    expect(count(s.calls, 'PUT /me/device-token')).toBe(1);
  });

  it('reads the snapshot when a push arrives with the app in front', async () => {
    const s = server(routes(registered));
    const f = fakeIo();
    const push = allowed();
    const core = createCore(deps(s, f, 'r'.repeat(43), nap, push.native));
    await core.boot();
    f.fire('connect');
    await settle();
    const before = count(s.calls, 'GET /me/active-ride');
    push.messages[0]();
    await settle();
    expect(count(s.calls, 'GET /me/active-ride')).toBe(before + 1);
    expect(core.stores.notification.getState()).toBeNull();
  });

  it('gives up the token on sign-out, and on a refused session', async () => {
    const s = server(routes(registered));
    const f = fakeIo();
    const push = allowed();
    const core = createCore(deps(s, f, 'r'.repeat(43), nap, push.native));
    await core.boot();
    f.fire('connect');
    await settle();
    await core.signOut();
    expect(push.native.deleteToken).toHaveBeenCalledTimes(1);

    const refused = server(
      routes({ 'POST /auth/refresh': () => ({ status: 401 }) }),
    );
    const other = allowed();
    const again = createCore(
      deps(refused, fakeIo(), 'r'.repeat(43), nap, other.native),
    );
    await again.boot();
    expect(other.native.deleteToken).toHaveBeenCalledTimes(1);
  });

  // A sign-out while offline couldn't delete it; the next start without a session gets another try
  it('gives up the token when the app starts signed out', async () => {
    const push = allowed();
    const core = createCore(deps(server({}), fakeIo(), undefined, nap, push.native));
    await core.boot();
    expect(push.native.deleteToken).toHaveBeenCalledTimes(1);
  });

  it('registers again for the next user on the same phone', async () => {
    const s = server(
      routes({ ...registered, 'POST /auth/otp/verify': () => ({ status: 200, body: pair }) }),
    );
    const f = fakeIo();
    const core = createCore(deps(s, f, 'r'.repeat(43), nap, allowed().native));
    await core.boot();
    f.fire('connect');
    await settle();
    await core.signOut();
    await core.signIn('+85512345678', '000000');
    f.fire('connect');
    await settle();
    expect(count(s.calls, 'PUT /me/device-token')).toBe(2);
  });

  it('signs out cleanly when the token cannot be deleted', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const s = server(routes(registered));
    const f = fakeIo();
    const core = createCore(
      deps(
        s,
        f,
        'r'.repeat(43),
        nap,
        allowed({ deleteToken: async () => Promise.reject(new Error('offline')) }).native,
      ),
    );
    await core.boot();
    await core.signOut();
    await settle();
    expect(core.stores.session.getState().status).toBe('signed_out');
    warn.mockRestore();
  });

  it('keeps working when the phone has no token (iOS without APNs)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const s = server(routes(registered));
    const f = fakeIo();
    const core = createCore(
      deps(
        s,
        f,
        'r'.repeat(43),
        nap,
        allowed({ getToken: async () => Promise.reject(new Error('no APNs')) }).native,
      ),
    );
    await core.boot();
    f.fire('connect');
    await settle();
    expect(core.stores.activeRide.getState().driver).toEqual(ride('in_progress', 4));
    expect(count(s.calls, 'PUT /me/device-token')).toBe(0);
    warn.mockRestore();
  });
});

describe('app lock', () => {
  const PIN = '123456';
  const signedIn = async (d: ReturnType<typeof deps>) => {
    const core = createCore(d);
    await core.boot();
    return core;
  };

  it('discards a successful PIN check if the screen was locked again during the check', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    const core = await signedIn(d);
    await core.enableLock(PIN);
    core.lock();
    const checking = core.unlock(PIN);
    core.lock();
    const result = await checking;
    expect(core.stores.security.getState().locked).toBe(true);
    expect(result.ok).toBe(false);
  });

  it.each(['interrupted', 'different account', 'same account signs in again'])(
    'rejects a PIN result from before %s',
    async reason => {
      const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
      const core = await signedIn(d);
      await core.enableLock(PIN);
      core.lock();
      let release!: () => void;
      const hash = d.pinHasher.hash;
      d.pinHasher.hash = async (salt, code) => {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        return hash(salt, code);
      };
      const checking = core.unlock(PIN);
      await settle();
      const session = core.stores.session;
      const initialUser = session.getState().me!;
      if (reason === 'interrupted') core.interruptPinCheck();
      else if (reason === 'different account')
        session.getState().signedIn({ ...initialUser, id: 'second' });
      else {
        await core.signOut();
        session.getState().signedIn(initialUser);
      }
      release();
      expect((await checking).ok).toBe(false);
    },
  );

  it('clears pending enrollment when sign-in replaces the account', async () => {
    let user = me;
    const d = deps(
      server(
        routes({
          'GET /me': () => ({ status: 200, body: user }),
          'POST /auth/otp/verify': () => ({ status: 200, body: pair }),
        }),
      ),
      fakeIo(),
      'r'.repeat(43),
    );
    const core = await signedIn(d);
    const set = d.pin.set;
    let finish!: () => void;
    d.pin.set = async hash => {
      await new Promise<void>(resolve => {
        finish = resolve;
      });
      await set(hash);
    };
    const pending = core.enableLock(PIN);
    await settle();
    user = { ...me, id: otherRideId, phone: '+85512345679' };
    const replacement = core.signIn(user.phone, '000000');
    await settle();
    finish();
    await Promise.all([pending, replacement]);
    expect(core.stores.session.getState().me?.id).toBe(user.id);
    expect(d.storedPin()).toBeUndefined();
    expect(core.stores.security.getState().enabled).toBe(false);
  });

  it('serializes enrollment with sign-out while a Keychain write is pending', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    const core = await signedIn(d);
    const set = d.pin.set;
    let finish!: () => void;
    d.pin.set = value =>
      new Promise<void>(resolve => {
        finish = () => {
          set(value).then(resolve);
        };
      });
    const enrollment = core.enableLock(PIN);
    await settle();
    await core.signOut();
    finish();
    await enrollment;
    await settle();
    expect(d.storedPin()).toBeUndefined();
    expect(core.stores.security.getState().enabled).toBe(false);
  });

  it('is off and unlocked by default', async () => {
    const core = await signedIn(
      deps(server(routes()), fakeIo(), 'r'.repeat(43)),
    );
    expect(core.stores.security.getState()).toMatchObject({
      enabled: false,
      locked: false,
    });
  });

  it('boots locked when a PIN is set, and the right PIN unlocks', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    await (await signedIn(d)).enableLock(PIN);
    const core = await signedIn(d); // next launch
    expect(core.stores.security.getState()).toMatchObject({
      enabled: true,
      locked: true,
    });
    expect(await core.unlock('000000')).toEqual({ ok: false, waitMs: 0 });
    expect(core.stores.security.getState().locked).toBe(true);
    expect(await core.unlock(PIN)).toEqual({ ok: true });
    expect(core.stores.security.getState()).toMatchObject({
      locked: false,
      waitMs: 0,
    });
  });

  it('keeps an enrolled session locked if its PIN disappears before verification', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    const core = await signedIn(d);
    await core.enableLock(PIN);
    core.lock();
    await d.pin.clear();
    expect(await core.unlock(PIN)).toEqual({ ok: false, waitMs: 0 });
    expect(core.stores.security.getState().locked).toBe(true);
  });

  it('boots locked when the Keychain refuses to say whether a PIN is set', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    d.pin.get = () => Promise.reject(new Error('keychain'));
    const core = await signedIn(d);
    expect(core.stores.security.getState().locked).toBe(true);
  });

  it('lock() locks only when a PIN is set', async () => {
    const core = await signedIn(
      deps(server(routes()), fakeIo(), 'r'.repeat(43)),
    );
    core.lock();
    expect(core.stores.security.getState().locked).toBe(false);
    await core.enableLock(PIN);
    core.lock();
    expect(core.stores.security.getState().locked).toBe(true);
  });

  it('shows the wait after the 5th wrong PIN', async () => {
    const core = await signedIn(
      deps(server(routes()), fakeIo(), 'r'.repeat(43)),
    );
    await core.enableLock(PIN);
    core.lock();
    for (let i = 0; i < 5; i++) await core.unlock('000000');
    expect(core.stores.security.getState()).toMatchObject({
      locked: true,
      waitMs: 30_000,
    });
  });

  it('the 10th wrong PIN signs out and clears the lock', async () => {
    const s = server(routes());
    let t = 0;
    const d = { ...deps(s, fakeIo(), 'r'.repeat(43)), elapsed: () => t };
    const core = await signedIn(d);
    await core.enableLock(PIN);
    core.lock();
    let last;
    for (let i = 0; i < 10; i++) {
      t += 10_000_000; // past every wait
      last = await core.unlock('000000');
    }
    expect(last).toEqual({ ok: false, wiped: true });
    expect(s.calls).toContain('POST /auth/logout');
    expect(d.secret()).toBeUndefined();
    expect(d.storedPin()).toBeUndefined();
    expect(core.stores.session.getState().status).toBe('signed_out');
    expect(core.stores.security.getState()).toMatchObject({
      enabled: false,
      locked: false,
    });
  });

  it('disableLock needs the right PIN', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    const core = await signedIn(d);
    await core.enableLock(PIN);
    expect(await core.disableLock('000000')).toEqual({ ok: false, waitMs: 0 });
    expect(core.stores.security.getState().enabled).toBe(true);
    expect(await core.disableLock(PIN)).toEqual({ ok: true });
    expect(core.stores.security.getState().enabled).toBe(false);
    expect(d.storedPin()).toBeUndefined();
  });

  it('changePin needs the old PIN', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    const core = await signedIn(d);
    await core.enableLock(PIN);
    expect(await core.changePin(PIN, '222222')).toEqual({ ok: true });
    core.lock();
    expect(await core.unlock(PIN)).toEqual({ ok: false, waitMs: 0 });
    expect(await core.unlock('222222')).toEqual({ ok: true });
  });

  it('any sign-out clears the PIN, so the next user on this phone is not locked out', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    const core = await signedIn(d);
    await core.enableLock(PIN);
    core.lock();
    await core.signOut();
    await settle();
    expect(d.storedPin()).toBeUndefined();
    expect(core.stores.security.getState()).toMatchObject({
      enabled: false,
      locked: false,
    });
  });

  it('enableLock leaves the lock off when the Keychain refuses the PIN', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    d.pin.set = () => Promise.reject(new Error('keychain'));
    const core = await signedIn(d);
    await expect(core.enableLock(PIN)).rejects.toThrow();
    expect(core.stores.security.getState().enabled).toBe(false);
  });

  it('boots with the wait that is still running, for the countdown', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    const first = await signedIn(d);
    await first.enableLock(PIN);
    for (let i = 0; i < 5; i++) await first.unlock('000000');
    const core = await signedIn(d); // next launch
    expect(core.stores.security.getState()).toMatchObject({
      locked: true,
      waitMs: 30_000,
    });
  });

  it('a reinstall drops a PIN the iOS Keychain kept', async () => {
    const d = deps(server(routes()), fakeIo(), 'r'.repeat(43));
    await (await signedIn(d)).enableLock(PIN);
    d.kv.remove('install');
    const core = await signedIn(d);
    expect(d.storedPin()).toBeUndefined();
    expect(core.stores.security.getState().locked).toBe(false);
  });
});

describe('driver availability from active rides', () => {
  const profile = routes()['GET /drivers/me']().body;
  const profileReply = (availability: DriverProfile['availability']) => ({
    status: 200,
    body: { ...profile, availability },
  });

  async function connect(extra: Routes = {}) {
    const s = server(
      routes({
        'GET /me/active-ride': () => ({
          status: 200,
          body: { rider: null, driver: null, offer: null },
        }),
        ...extra,
      }),
    );
    const f = fakeIo();
    const core = createCore(deps(s, f, pair.refreshToken));
    await core.boot();
    f.fire('connect');
    await settle();
    return { core, f, calls: s.calls };
  }

  it.each(['pending', 'expired', 'cancelled'])(
    'refreshes on an offer update with status %s',
    async status => {
      const expected = status === 'pending' ? 'reserved' : 'available';
      let availability: DriverProfile['availability'] =
        status === 'pending' ? 'available' : 'reserved';
      const { core, f } = await connect({
        'GET /drivers/me': () => profileReply(availability),
      });
      if (status !== 'pending') {
        f.fire(OFFER_UPDATED_EVENT, offer);
        await settle();
      }

      availability = expected;
      f.fire(OFFER_UPDATED_EVENT, { ...offer, status });
      await settle();

      expect(core.stores.driverMode.getState().availability).toBe(expected);
    },
  );

  it('refreshes when a new pending offer arrives before the old expiry update', async () => {
    let availability: DriverProfile['availability'] = 'available';
    const { core, f } = await connect({
      'GET /drivers/me': () => profileReply(availability),
    });
    // The first pending event arrived after its offer expired on the server.
    const previousOffer = { ...offer, expiresAt: '2020-01-01T00:00:00.000Z' };
    f.fire(OFFER_UPDATED_EVENT, previousOffer);
    await settle();

    availability = 'reserved';
    f.fire(OFFER_UPDATED_EVENT, {
      ...offer,
      id: '00000000-0000-4000-8000-000000000004',
      rideId: otherRideId,
    });
    f.fire(OFFER_UPDATED_EVENT, { ...previousOffer, status: 'expired' });
    await settle();

    expect(core.stores.driverMode.getState().availability).toBe('reserved');
  });

  it.each([
    ['decline', 'available', { ...offer, status: 'declined' }],
    ['accept', 'on_trip', ride('driver_assigned', 2)],
  ] as const)('refreshes after %s', async (action, expected, body) => {
    let availability: DriverProfile['availability'] = 'reserved';
    const { core, f } = await connect({
      'GET /drivers/me': () => profileReply(availability),
      [`POST /offers/${offerId}/${action}`]: () => {
        availability = expected;
        return { status: 200, body };
      },
    });
    f.fire(OFFER_UPDATED_EVENT, offer);
    await settle();

    await core[action](offerId);
    await settle();

    expect(core.stores.driverMode.getState().availability).toBe(expected);
  });

  it('refreshes after accepting an offer while the previous assignment is still cached', async () => {
    let availability: DriverProfile['availability'] = 'on_trip';
    const { core, f } = await connect({
      'GET /drivers/me': () => profileReply(availability),
      'GET /me/active-ride': () => ({
        status: 200,
        body: {
          rider: null,
          driver: { ...ride('driver_assigned', 2), id: otherRideId },
          offer: null,
        },
      }),
      [`POST /offers/${offerId}/accept`]: () => {
        availability = 'on_trip';
        return { status: 200, body: ride('driver_assigned', 2) };
      },
    });
    // The server cancelled the previous ride, and its socket update is delayed.
    availability = 'reserved';
    f.fire(OFFER_UPDATED_EVENT, offer);
    await settle();
    expect(core.stores.driverMode.getState().availability).toBe('reserved');

    await core.accept(offerId);
    await settle();

    expect(core.stores.driverMode.getState().availability).toBe('on_trip');
  });

  it('refreshes on a completed driver ride', async () => {
    let availability: DriverProfile['availability'] = 'on_trip';
    const { core, f } = await connect({
      'GET /drivers/me': () => profileReply(availability),
      'GET /me/active-ride': routes()['GET /me/active-ride'],
    });

    availability = 'offline';
    f.fire(RIDE_UPDATED_EVENT, ride('completed', 5));
    await settle();

    expect(core.stores.driverMode.getState().availability).toBe('offline');
  });

  it('skips profile reads for a duplicate offer and a rider ride update', async () => {
    const { f, calls } = await connect();
    f.fire(OFFER_UPDATED_EVENT, offer);
    await settle();
    const before = calls.length;

    f.fire(OFFER_UPDATED_EVENT, { ...offer });
    f.fire(RIDE_UPDATED_EVENT, { ...ride('searching', 1), id: otherRideId });
    await settle();

    expect(calls.slice(before)).not.toContain('GET /drivers/me');
  });

  it('never reads the driver profile for a rider-only user', async () => {
    const { f, calls } = await connect({
      'GET /me': () => ({ status: 200, body: rider }),
    });
    f.fire(OFFER_UPDATED_EVENT, offer);
    await settle();

    expect(calls).not.toContain('GET /drivers/me');
  });

  it('keeps a newer toggle when an offer-triggered profile read finishes', async () => {
    let reply: Routes[string] = () => profileReply('available');
    const { core, f } = await connect({
      'GET /drivers/me': () => reply(),
      'PUT /drivers/me/availability': () => ({
        status: 200,
        body: { availability: 'offline' },
      }),
    });
    let finish!: (result: Reply) => void;
    const reading = new Promise<Reply>(resolve => {
      finish = resolve;
    });
    reply = () => reading;
    f.fire(OFFER_UPDATED_EVENT, offer);

    await core.setOnline(false);
    finish({
      status: 200,
      body: { ...profile, availability: 'reserved', verification: 'suspended' },
    });
    await settle();

    expect(core.stores.driverMode.getState()).toMatchObject({
      availability: 'offline',
      verification: 'suspended',
    });
  });
});

it('refreshes driver verification and availability on reconnect and ignores an earlier profile response', async () => {
  const profile = routes()['GET /drivers/me']();
  const pending = {
    ...profile,
    body: { ...profile.body, verification: 'pending' },
  };
  let reply = async () => pending;
  const f = fakeIo();
  const core = createCore(
    deps(
      server(routes({ 'GET /drivers/me': () => reply() })),
      f,
      'r'.repeat(43),
    ),
  );
  await core.boot();
  let finish!: () => void;
  const delayed = new Promise<typeof pending>(resolve => {
    finish = () => resolve(pending);
  });
  reply = () => delayed;
  expect(core.stores.driverMode.getState().verification).toBe('pending');
  f.fire('connect');
  await settle();
  reply = async () => ({
    ...profile,
    body: { ...profile.body, availability: 'offline' },
  });
  f.fire('connect');
  await settle();
  expect(core.stores.driverMode.getState().availability).toBe('offline');
  expect(core.stores.driverMode.getState().verification).toBe('verified');
  finish();
  await settle();
  expect(core.stores.driverMode.getState().availability).toBe('offline');
  expect(core.stores.driverMode.getState().verification).toBe('verified');
});

it('keeps a newer driver toggle while applying verification from a delayed profile read', async () => {
  const profile = routes()['GET /drivers/me']();
  let reply = async () => profile;
  const core = createCore(
    deps(
      server(
        routes({
          'GET /drivers/me': () => reply(),
          'PUT /drivers/me/availability': () => ({
            status: 200,
            body: { availability: 'available' },
          }),
        }),
      ),
      fakeIo(),
      'r'.repeat(43),
    ),
  );
  await core.boot();
  let finish!: () => void;
  reply = () =>
    new Promise(resolve => {
      finish = () =>
        resolve({
          ...profile,
          body: { ...profile.body, verification: 'suspended' },
        });
    });
  const refresh = core.refreshAvailability();
  await settle();
  await core.setOnline(true);
  expect(core.stores.driverMode.getState().verification).toBe('verified');
  finish();
  await refresh;
  expect(core.stores.driverMode.getState().availability).toBe('available');
  expect(core.stores.driverMode.getState().verification).toBe('suspended');
});

it('applies a profile availability refresh across a location permission update', async () => {
  const profile = routes()['GET /drivers/me']();
  let reply = async () => profile;
  const core = createCore(
    deps(
      server(routes({ 'GET /drivers/me': () => reply() })),
      fakeIo(),
      'r'.repeat(43),
    ),
  );
  await core.boot();
  let finish!: () => void;
  reply = () =>
    new Promise(resolve => {
      finish = () =>
        resolve({
          ...profile,
          body: { ...profile.body, availability: 'offline' },
        });
    });
  const refresh = core.refreshAvailability();
  await settle();
  core.stores.driverMode.setState({ locationPermission: 'foreground' });
  finish();
  await refresh;
  expect(core.stores.driverMode.getState()).toMatchObject({
    availability: 'offline',
    locationPermission: 'foreground',
  });
});

it('ignores a superseded profile read even when the latest read is offline', async () => {
  const profile = routes()['GET /drivers/me']();
  let reply = async () => profile;
  const core = createCore(
    deps(
      server(routes({ 'GET /drivers/me': () => reply() })),
      fakeIo(),
      'r'.repeat(43),
    ),
  );
  await core.boot();
  let finish!: () => void;
  reply = () =>
    new Promise(resolve => {
      finish = () =>
        resolve({
          ...profile,
          body: { ...profile.body, availability: 'offline' },
        });
    });
  const first = core.refreshAvailability();
  await settle();
  reply = async () => {
    throw new Error('network unavailable');
  };
  await core.refreshAvailability();
  finish();
  await first;
  expect(core.stores.driverMode.getState().availability).toBe('on_trip');
});

it('forwards a rider cancellation retry key and still generates a default key for driver cancellation', async () => {
  const path = `/rides/${rideId}/cancel`;
  const s = server(
    routes({
      [`POST ${path}`]: () => ({ status: 200, body: ride('cancelled', 2) }),
    }),
  );
  const core = createCore(deps(s, fakeIo(), pair.refreshToken));
  await core.boot();
  const key = '00000000-0000-4000-8000-0000000000bb';
  await core.cancel(rideId, 'changed_mind', key);
  await core.cancel(rideId, 'other');
  const calls = jest
    .mocked(s.fetch)
    .mock.calls.filter(([url]) => String(url).endsWith(path));
  expect(calls).toHaveLength(2);
  expect(calls[0][1]).toMatchObject({
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: key },
    body: JSON.stringify({ reason: 'changed_mind' }),
  });
  expect(calls[1][1]).toMatchObject({
    method: 'POST',
    headers: {
      [IDEMPOTENCY_KEY_HEADER]: expect.stringMatching(/^[0-9a-f-]{36}$/),
    },
    body: JSON.stringify({ reason: 'other' }),
  });
  expect(calls[1][1]?.headers).not.toMatchObject({
    [IDEMPOTENCY_KEY_HEADER]: key,
  });
});

describe('identity check', () => {
  const attempt = {
    id: '00000000-0000-4000-8000-0000000000a1',
    provider: 'manual',
    status: 'pending_capture',
    livenessPrompt: { gesture: 'blink', digits: '0123' },
    expiresAt: '2026-12-23T01:00:00.000Z',
    decisionReason: null,
    createdAt: '2026-12-23T00:00:00.000Z',
  };
  const getAttempt = 'GET /drivers/me/verification';
  const pendingRoutes = (extra: Routes = {}) =>
    routes({
      'GET /drivers/me': () => ({ status: 200, body: pendingProfile }),
      [getAttempt]: () => ({ status: 200, body: attempt }),
      'POST /auth/logout': () => ({ status: 204 }),
      ...extra,
    });
  // The server's nudge carries nothing: the app re-reads and applies what it finds
  it.each(['a suspension', 'a refusal'])(
    're-reads the profile once on driver:updated and applies %s',
    async change => {
      let changed = false;
      const s = server(
        pendingRoutes({
          'GET /drivers/me': () => ({
            status: 200,
            body:
              changed && change === 'a suspension'
                ? { ...pendingProfile, verification: 'suspended' }
                : pendingProfile,
          }),
          [getAttempt]: () => ({
            status: 200,
            body: changed ? { ...attempt, status: 'rejected' } : attempt,
          }),
        }),
      );
      const f = fakeIo();
      const core = createCore(deps(s, f, pair.refreshToken));
      await core.boot();
      f.fire('connect');
      await settle();
      expect(core.stores.kyc.getState().attempt?.status).toBe(
        'pending_capture',
      );
      const before = s.calls.length;

      changed = true;
      f.fire(DRIVER_UPDATED_EVENT, {});
      await settle();

      expect(
        s.calls.slice(before).filter(call => call === 'GET /drivers/me'),
      ).toHaveLength(1);
      if (change === 'a suspension') {
        expect(core.stores.driverMode.getState().verification).toBe(
          'suspended',
        );
        expect(core.stores.kyc.getState().attempt).toBeNull();
      } else {
        expect(core.stores.kyc.getState().attempt?.status).toBe('rejected');
      }
    },
  );

  it('reads nothing for a driver:updated that arrives after sign-out', async () => {
    const s = server(pendingRoutes());
    const f = fakeIo();
    const core = createCore(deps(s, f, pair.refreshToken));
    await core.boot();
    f.fire('connect');
    await settle();
    await core.signOut();
    const before = s.calls.length;

    f.fire(DRIVER_UPDATED_EVENT, {});
    await settle();

    expect(s.calls).toHaveLength(before);
  });

  const saved = (userId = me.id) =>
    JSON.stringify({
      userId,
      savedAt: Date.now(),
      attempt,
      slots: {
        national_id: { type: 'image/jpeg', key: 'key-1', uploaded: false },
      },
    });
  const withCapture = (d: ReturnType<typeof deps>, userId = me.id) => {
    d.disk.set('manifest', saved(userId));
    d.disk.set('national_id', 'bytes');
  };
  const signedInPending = async (s = server(pendingRoutes())) => {
    const f = fakeIo();
    const d = deps(s, f, pair.refreshToken);
    const core = createCore(d);
    await core.boot();
    withCapture(d);
    return { s, f, d, core };
  };
  const cached = (d: ReturnType<typeof deps>) =>
    d.kv.set(
      'session-cache.v1',
      JSON.stringify({ me, verification: 'pending' }),
    );

  it('loads the saved captures at an offline boot from the cached session', async () => {
    const s = server({});
    s.state.offline = true;
    const d = deps(s, fakeIo(), pair.refreshToken, () => new Promise(() => {}));
    cached(d);
    withCapture(d);
    const core = createCore(d);
    core.boot();
    await settle();

    expect(core.stores.kyc.getState()).toMatchObject({
      attempt: { id: attempt.id },
      slots: { national_id: { status: 'waiting' } },
    });
  });

  it.each(['connect', 'resume'])(
    'reads the attempt and sends what waited on %s while pending',
    async trigger => {
      const s = server(pendingRoutes());
      const f = fakeIo();
      const d = deps(s, f, pair.refreshToken);
      withCapture(d);
      const core = createCore(d);
      await core.boot();
      expect(s.calls).not.toContain(getAttempt);

      if (trigger === 'connect') f.fire('connect');
      else await core.refreshAvailability();
      await settle();

      expect(s.calls).toContain(getAttempt);
      expect(d.captures.upload).toHaveBeenCalledTimes(1);
      expect(core.stores.kyc.getState().slots.national_id.status).toBe(
        'uploaded',
      );
    },
  );

  it('clears the check once the profile is no longer pending', async () => {
    let verification = 'pending';
    const { d, core } = await signedInPending(
      server(
        pendingRoutes({
          'GET /drivers/me': () => ({
            status: 200,
            body: { ...pendingProfile, verification },
          }),
        }),
      ),
    );
    await core.refreshAvailability();
    await settle();
    expect(core.stores.kyc.getState().attempt).not.toBeNull();

    verification = 'verified';
    await core.refreshAvailability();

    expect(core.stores.kyc.getState().attempt).toBeNull();
    expect(d.disk.size).toBe(0);
  });

  it('opens the check again if the driver goes back to pending', async () => {
    let verification = 'verified';
    const { core } = await signedInPending(
      server(
        pendingRoutes({
          'GET /drivers/me': () => ({
            status: 200,
            body: { ...pendingProfile, verification },
          }),
        }),
      ),
    );
    await core.refreshAvailability();
    verification = 'pending';
    await core.refreshAvailability();
    await settle();

    expect(core.stores.kyc.getState().attempt).toEqual(attempt);
  });

  it('wipes the captures on sign-out', async () => {
    const { d, core } = await signedInPending();
    await core.refreshAvailability();
    await settle();
    expect(d.disk.has('manifest')).toBe(true);

    await core.signOut();

    expect(d.disk.size).toBe(0);
    expect(core.stores.kyc.getState().attempt).toBeNull();
  });

  it('wipes leftover captures when boot finds no session', async () => {
    const d = deps(server({}), fakeIo());
    withCapture(d);
    await createCore(d).boot();
    expect(d.disk.size).toBe(0);
  });

  it("wipes the previous account's captures when another one signs in", async () => {
    const d = deps(server(pendingRoutes()), fakeIo(), pair.refreshToken);
    withCapture(d, 'someone-else');
    await createCore(d).boot();
    expect(d.disk.size).toBe(0);
  });

  // Roles are claims in the access token: the one from before applying gets 403 on every driver route
  const applicant = (refresh: () => Reply) => {
    let applied = false;
    let token = 'rider';
    return server(
      pendingRoutes({
        'POST /auth/refresh': () => {
          if (!applied) return { status: 200, body: pair };
          const reply = refresh();
          if (reply.status === 200) token = 'driver';
          return reply;
        },
        'GET /me': () => ({ status: 200, body: applied ? me : rider }),
        'POST /drivers/me': () => {
          applied = true;
          return { status: 201, body: pendingProfile };
        },
        'POST /drivers/me/verification': () =>
          token === 'driver' ? { status: 201, body: attempt } : { status: 403 },
      }),
    );
  };

  it('can start the check right after applying, with a token that has the driver role', async () => {
    const s = applicant(() => ({ status: 200, body: pair }));
    const core = createCore(deps(s, fakeIo(), pair.refreshToken));
    await core.boot();
    await core.becomeDriver(driverApplication);

    await core.kyc.start();

    expect(core.stores.kyc.getState().attempt).toEqual(attempt);
  });

  it('reports offline when the token cannot be renewed after applying', async () => {
    const s = applicant(() => ({ status: 503 }));
    const core = createCore(deps(s, fakeIo(), pair.refreshToken));
    await core.boot();

    await expect(core.becomeDriver(driverApplication)).rejects.toEqual(
      new ApiError(0, null),
    );
    expect(core.stores.session.getState().me).toEqual(rider);
  });

  it('stays signed out when the renewal after applying is refused', async () => {
    const s = applicant(() => ({ status: 401 }));
    const core = createCore(deps(s, fakeIo(), pair.refreshToken));
    await core.boot();

    await expect(core.becomeDriver(driverApplication)).resolves.toBeUndefined();

    expect(core.stores.session.getState().status).toBe('signed_out');
    expect(s.calls.slice(-1)).toEqual(['POST /auth/refresh']);
  });
});

describe('reconciling jobs with the server', () => {
  const jobsKey = 'active-jobs.v1';
  const userB = { ...me, id: '00000000-0000-4000-8000-0000000000d2' };
  const driving = { ...ride('driver_assigned', 2), id: otherRideId };
  const point = {
    lat: 11.55,
    lng: 104.92,
    recordedAt: '2026-11-01T10:00:00.000Z',
  };

  // What a server that names `held` answers
  const read = ({ held = {}, ...now }: Record<string, unknown> = {}) => ({
    status: 200,
    body: {
      rider: null,
      driver: null,
      offer: null,
      ...now,
      held: { rider: null, driver: null, offer: null, ...(held as object) },
    },
  });

  function deferred() {
    let resolve!: (reply: Reply) => void;
    const promise = new Promise<Reply>(done => (resolve = done));
    return { promise, resolve };
  }

  // asked: the query of every read, '' when the phone named nothing
  function phone(extra: Routes = {}, first = read()) {
    const asked: string[] = [];
    let answer: () => Reply | Promise<Reply> = () => first;
    const s = server(
      routes({
        'GET /me/active-ride': query => {
          asked.push(query ?? '');
          return answer();
        },
        ...extra,
      }),
    );
    const f = fakeIo();
    return {
      s,
      f,
      d: deps(s, f, pair.refreshToken),
      asked,
      answers(next: typeof answer) {
        answer = next;
      },
    };
  }

  // A fresh app on the same phone (storage and Keychain), connected
  async function launch(d: ReturnType<typeof deps>, f = fakeIo()) {
    const core = createCore({ ...d, io: f.io });
    await core.boot();
    f.fire('connect');
    await settle();
    return { core, f, jobs: core.stores.activeRide.getState };
  }

  async function reconnect(f: ReturnType<typeof fakeIo>) {
    f.fire('disconnect');
    f.fire('connect');
    await settle();
  }

  it.each([
    ['rider', 'completed'],
    ['rider', 'cancelled'],
    ['rider', 'no_driver_found'],
    ['driver', 'completed'],
    ['driver', 'cancelled'],
  ] as const)(
    'shows how a held %s ride ended while the socket was down: %s',
    async (side, status) => {
      const p = phone({}, read({ [side]: ride('searching', 4) }));
      const { f, jobs } = await launch(p.d, p.f);
      p.answers(() => read({ held: { [side]: ride(status, 5) } }));

      await reconnect(f);

      expect({ asked: p.asked.at(-1), ride: jobs()[side] }).toEqual({
        asked: `${side}RideId=${rideId}`,
        ride: ride(status, 5),
      });
    },
  );

  it.each(['rider', 'driver'] as const)(
    'names a %s ride that was active before the app was killed, until it has seen it end',
    async side => {
      const p = phone({}, read({ [side]: ride('in_progress', 4) }));
      await launch(p.d, p.f);
      p.answers(() => read({ held: { [side]: ride('completed', 5) } }));

      const { jobs } = await launch(p.d);
      expect({ asked: p.asked.at(-1), ride: jobs()[side] }).toEqual({
        asked: `${side}RideId=${rideId}`,
        ride: ride('completed', 5),
      });

      p.answers(() => read());
      await launch(p.d);
      expect(p.asked.at(-1)).toBe('');
    },
  );

  it.each(['unlocked', 'locked'])(
    'names the remembered ride after an offline boot from the cached session, app %s',
    async lock => {
      const p = phone({}, read({ rider: ride('in_progress', 4) }));
      const first = await launch(p.d, p.f);
      if (lock === 'locked') await first.core.enableLock('123456');
      p.answers(() => read({ held: { rider: ride('completed', 5) } }));
      p.s.state.offline = true;
      let retry!: () => void;
      const f = fakeIo();
      const core = createCore({
        ...p.d,
        io: f.io,
        sleep: () => new Promise<void>(resolve => (retry = resolve)),
      });
      const booting = core.boot();
      await settle();
      expect(core.stores.session.getState().status).toBe('signed_in');

      p.s.state.offline = false;
      retry();
      await booting;
      f.fire('connect');
      await settle();

      expect({
        asked: p.asked.at(-1),
        ride: core.stores.activeRide.getState().rider,
        locked: core.stores.security.getState().locked,
      }).toEqual({
        asked: `riderRideId=${rideId}`,
        ride: ride('completed', 5),
        locked: lock === 'locked',
      });
    },
  );

  it('keeps a booking confirmed while the read was in flight, and reads again naming it', async () => {
    const booked = ride('searching', 1);
    const p = phone({ 'POST /rides': () => ({ status: 201, body: booked }) });
    const { core, f, jobs } = await launch(p.d, p.f);
    const stale = deferred();
    p.answers(() => stale.promise);
    f.fire('connect');
    await settle();
    await core.book('quote');
    p.answers(() => read({ rider: booked, held: { rider: booked } }));

    stale.resolve(read());
    await settle();

    expect({ asked: p.asked.slice(1), ride: jobs().rider }).toEqual({
      asked: ['', `riderRideId=${rideId}`],
      ride: booked,
    });
  });

  it('keeps an offer that arrived while the read was in flight, and reads again naming it', async () => {
    const p = phone();
    const { f, jobs } = await launch(p.d, p.f);
    const stale = deferred();
    p.answers(() => stale.promise);
    f.fire('connect');
    await settle();
    f.fire(OFFER_UPDATED_EVENT, offer);
    p.answers(() => read({ offer, held: { offer } }));

    stale.resolve(read());
    await settle();

    expect(p.asked.slice(1)).toEqual(['', `offerId=${offerId}`]);
    expect(jobs().offer).toMatchObject({ id: offerId, status: 'pending' });
  });

  it('never applies the older of two overlapping reads that answer in reverse order', async () => {
    const booked = ride('searching', 1);
    const p = phone();
    const { f, jobs } = await launch(p.d, p.f);
    const older = deferred();
    const newer = deferred();
    const replies = [older.promise, newer.promise];
    p.answers(() => replies.shift() ?? read({ rider: booked }));
    f.fire('connect');
    f.fire('connect');
    await settle();

    newer.resolve(read({ rider: booked }));
    await settle();
    older.resolve(read());
    await settle();

    expect({ reads: p.asked.length, ride: jobs().rider }).toEqual({
      reads: 4,
      ride: booked,
    });
  });

  it('keeps a ride ended during the read, when the read still says it is active', async () => {
    const p = phone({}, read({ rider: ride('in_progress', 4) }));
    const { f, jobs } = await launch(p.d, p.f);
    const older = deferred();
    p.answers(() => older.promise);
    f.fire('connect');
    await settle();
    f.fire(RIDE_UPDATED_EVENT, ride('completed', 5));

    older.resolve(
      read({
        rider: ride('in_progress', 4),
        held: { rider: ride('in_progress', 4) },
      }),
    );
    await settle();

    expect(jobs().rider).toEqual(ride('completed', 5));
  });

  it.each(['declined', 'expired'])(
    'keeps an offer %s during the read, when the read still says it is pending',
    async status => {
      const p = phone({}, read({ offer }));
      const { f, jobs } = await launch(p.d, p.f);
      const older = deferred();
      p.answers(() => older.promise);
      f.fire('connect');
      await settle();
      f.fire(OFFER_UPDATED_EVENT, { ...offer, status });

      older.resolve(read({ offer, held: { offer } }));
      await settle();

      expect(jobs().offer?.status).toBe(status);
    },
  );

  it('keeps a ride accepted during the read', async () => {
    const accepted = ride('driver_assigned', 2);
    const p = phone(
      {
        [`POST /offers/${offerId}/accept`]: () => ({
          status: 200,
          body: accepted,
        }),
      },
      read({ offer }),
    );
    const { core, f, jobs } = await launch(p.d, p.f);
    const older = deferred();
    p.answers(() => older.promise);
    f.fire('connect');
    await settle();
    await core.accept(offerId);
    p.answers(() =>
      read({
        driver: accepted,
        held: { driver: accepted, offer: { ...offer, status: 'accepted' } },
      }),
    );

    older.resolve(read({ offer, held: { offer } }));
    await settle();

    expect(jobs().driver).toEqual(accepted);
    expect(p.asked.at(-1)).toBe(`driverRideId=${rideId}&offerId=${offerId}`);
  });

  it('names nothing the user has already dismissed', async () => {
    const ended = read({
      held: {
        rider: ride('completed', 5),
        offer: { ...offer, status: 'expired' },
      },
    });
    const p = phone({}, read({ rider: ride('in_progress', 4), offer }));
    const { f, jobs } = await launch(p.d, p.f);
    p.answers(() => ended);
    await reconnect(f);
    jobs().dismissRiderRide(rideId);
    jobs().dismissDriverItem(offerId);

    await reconnect(f);

    expect(p.asked.at(-1)).toBe('');
  });

  it('leaves no offer behind once the accepted ride ended and was dismissed', async () => {
    const accepted = ride('driver_assigned', 2);
    const p = phone(
      {
        [`POST /offers/${offerId}/accept`]: () => ({
          status: 200,
          body: accepted,
        }),
      },
      read({ offer }),
    );
    const { core, f, jobs } = await launch(p.d, p.f);
    await core.accept(offerId);
    f.fire(RIDE_UPDATED_EVENT, ride('completed', 5));
    // The server only says how the named ids stand
    p.answers(() => {
      const named = p.asked.at(-1)!;
      return read({
        held: {
          driver: named.includes('driverRideId') ? ride('completed', 5) : null,
          offer: named.includes('offerId')
            ? { ...offer, status: 'accepted' }
            : null,
        },
      });
    });
    jobs().dismissDriverItem(rideId);

    await reconnect(f);
    await reconnect(f);

    expect([jobs().driver, jobs().offer]).toEqual([null, null]);
  });

  it('keeps the newer remembered driver ride when a restart sends an old queued step before any read', async () => {
    const next = { ...ride('driver_assigned', 2), id: otherRideId };
    const arrived = { ...next, status: 'driver_arrived', version: 3 };
    const p = phone(
      {
        [`POST /rides/${rideId}/complete`]: () => ({
          status: 200,
          body: ride('completed', 5),
        }),
        [`POST /offers/${offerId}/accept`]: () => ({
          status: 200,
          body: next,
        }),
      },
      read({ driver: ride('in_progress', 4) }),
    );
    const first = await launch(p.d, p.f);
    p.s.state.offline = true;
    await first.core.step(rideId, 'complete');
    p.s.state.offline = false;
    await first.core.accept(offerId);
    p.answers(() => ({ status: 500 }));

    const { core, f, jobs } = await launch(p.d);
    expect(core.queue.pending().steps).toEqual([]);
    expect(jobs().driver).toBeNull();
    expect(p.d.kv.get(jobsKey)).toContain(otherRideId);

    f.fire(RIDE_UPDATED_EVENT, arrived);
    expect([jobs().rider, jobs().driver]).toEqual([null, arrived]);
    await reconnect(f);
    expect(p.asked.at(-1)).toBe(`driverRideId=${otherRideId}`);
  });

  it('shows the ride a queued step answers when no driver ride is held or remembered', async () => {
    const p = phone({
      [`POST /rides/${rideId}/complete`]: () => ({
        status: 200,
        body: ride('completed', 5),
      }),
    });
    const { core, jobs } = await launch(p.d, p.f);

    await core.step(rideId, 'complete');

    expect(jobs().driver).toEqual(ride('completed', 5));
  });

  it('reads again when an older read answers after a newer one that changed no id', async () => {
    const p = phone();
    const { f, jobs } = await launch(p.d, p.f);
    const older = deferred();
    const newer = deferred();
    const replies = [older.promise, newer.promise];
    p.answers(() => replies.shift() ?? read());
    f.fire('connect');
    f.fire('connect');
    await settle();

    newer.resolve(read());
    await settle();
    older.resolve(read({ rider: ride('searching', 1) }));
    await settle();

    expect({ reads: p.asked.length, ride: jobs().rider }).toEqual({
      reads: 4,
      ride: null,
    });
  });

  it('stops naming a remembered ride once a read has answered null for it', async () => {
    const p = phone();
    p.d.kv.set(
      jobsKey,
      JSON.stringify({ userId: me.id, riderRideId: rideId }),
    );
    const { f } = await launch(p.d, p.f);

    await reconnect(f);

    expect(p.asked).toEqual([`riderRideId=${rideId}`, '']);
  });

  it('forgets the remembered ids on sign-out: the next account names nothing', async () => {
    let user = me;
    const p = phone(
      {
        'GET /me': () => ({ status: 200, body: user }),
        'POST /auth/otp/verify': () => ({ status: 200, body: pair }),
        'POST /auth/logout': () => ({ status: 204 }),
      },
      read({ rider: ride('in_progress', 4) }),
    );
    const { core, f } = await launch(p.d, p.f);
    expect(p.d.kv.get(jobsKey)).toContain(rideId);

    await core.signOut();
    expect(p.d.kv.get(jobsKey)).toBeUndefined();

    user = userB;
    p.answers(() => read());
    await core.signIn('+85598765432', '123456');
    f.fire('connect');
    await settle();
    expect(p.asked).toEqual(['', '']);
  });

  it('names nothing of the cached account when the stored token turns out to be another’s', async () => {
    let user = me;
    const p = phone(
      { 'GET /me': () => ({ status: 200, body: user }) },
      read({ rider: ride('in_progress', 4) }),
    );
    await launch(p.d, p.f);
    expect(p.d.kv.get(jobsKey)).toContain(rideId);

    user = userB;
    p.answers(() => read());
    await launch(p.d);

    expect(p.asked).toEqual(['', '']);
  });

  it.each([
    [
      'its own',
      JSON.stringify({ userId: me.id, riderRideId: rideId }),
      `riderRideId=${rideId}`,
    ],
    [
      'another account’s',
      JSON.stringify({ userId: userB.id, riderRideId: rideId }),
      '',
    ],
    ['corrupt', '{', ''],
    ['empty', 'null', ''],
    [
      'holding a bad id',
      JSON.stringify({
        userId: me.id,
        riderRideId: 'nope',
        driverRideId: otherRideId,
      }),
      '',
    ],
  ])('reads with a remembered record that is %s', async (_, record, asked) => {
    const p = phone();
    p.d.kv.set(jobsKey, record);

    const { core } = await launch(p.d, p.f);

    expect(p.asked).toEqual([asked]);
    expect(core.stores.session.getState().status).toBe('signed_in');
  });

  it.each([500, 400])(
    'keeps the store and the remembered ids when the read answers %i, and still sends the queue',
    async status => {
      const p = phone(
        {
          'POST /drivers/me/locations': () => ({
            status: 200,
            body: { dropped: 0 },
          }),
        },
        read({ driver: ride('in_progress', 4) }),
      );
      const { core, f, jobs } = await launch(p.d, p.f);
      p.answers(() => ({ status }));
      await core.reportPosition(point); // the fake socket is not up: queued

      await reconnect(f);
      expect(jobs().driver).toEqual(ride('in_progress', 4));
      expect(core.queue.pending().points).toBe(0);

      await launch(p.d); // its read fails too
      await launch(p.d);
      expect(p.asked.slice(1)).toEqual(
        Array(3).fill(`driverRideId=${rideId}`),
      );
    },
  );

  it.each([
    ['rider', ride('in_progress', 5)],
    ['driver', { ...driving, status: 'driver_arrived', version: 3 }],
  ] as const)(
    'keeps both remembered ids when a %s event beats the first read after a restart',
    async (side, event) => {
      const jobsNow = { rider: ride('in_progress', 4), driver: driving };
      const p = phone({}, read(jobsNow));
      await launch(p.d, p.f);
      const first = deferred();
      p.answers(() => first.promise);
      const { f, jobs } = await launch(p.d);
      p.answers(() => read({ ...jobsNow, [side]: event }));

      f.fire(RIDE_UPDATED_EVENT, event);
      first.resolve(read(jobsNow));
      await settle();

      expect(p.asked.at(-1)).toBe(
        `riderRideId=${rideId}&driverRideId=${otherRideId}`,
      );
      expect(jobs()[side]).toEqual(event);
    },
  );

  it.each<[string, Reply]>([
    ['replayed', { status: 200, body: ride('completed', 5) }],
    [
      'refused',
      {
        status: 409,
        body: { code: 'INVALID_TRANSITION', ride: ride('completed', 5) },
      },
    ],
  ])(
    'keeps the newly accepted ride when a queued step of the old one is %s',
    async (_, reply) => {
      const next = { ...ride('driver_assigned', 2), id: otherRideId };
      const p = phone(
        {
          [`POST /rides/${rideId}/complete`]: () => reply,
          [`POST /offers/${offerId}/accept`]: () => ({
            status: 200,
            body: next,
          }),
        },
        read({ driver: ride('in_progress', 4) }),
      );
      const { core, f, jobs } = await launch(p.d, p.f);
      p.s.state.offline = true;
      await core.step(rideId, 'complete'); // the server did it, the answer was lost
      p.s.state.offline = false;
      f.fire(OFFER_UPDATED_EVENT, { ...offer, rideId: otherRideId });
      await core.accept(offerId);

      await core.queue.flush();

      expect(core.queue.pending().steps).toEqual([]);
      expect(jobs().driver).toEqual(next);
    },
  );
});
