import {
  type DriverVerificationAttempt,
  IDEMPOTENCY_KEY_HEADER,
  type VerificationMediaSlot,
} from '@lern/contracts';
import { createKycStore } from '../stores/kyc.store';
import { ApiError, createApi } from './api.service';
import type { CaptureFiles, CaptureUpload } from './capture-files.service';
import { createKyc, type Kyc } from './kyc.service';

const userA = 'user-a';
const userB = 'user-b';
const T0 = Date.parse('2026-12-23T00:00:00.000Z');
const HOUR = 3_600_000;
const attemptId = (n: number) => `00000000-0000-4000-8000-0000000000a${n}`;
const attemptOf = (
  n: number,
  status: DriverVerificationAttempt['status'] = 'pending_capture',
): DriverVerificationAttempt => ({
  id: attemptId(n),
  provider: 'manual',
  status,
  livenessPrompt: { gesture: 'blink', digits: '0123' },
  expiresAt: new Date(T0 + HOUR).toISOString(),
  decisionReason: null,
  createdAt: new Date(T0).toISOString(),
});

type Reply = { status: number; body?: unknown };
// 'lost' = the server does the work, the answer never arrives; a function answers when it likes
type Scripted = Reply | 'lost' | ((normal: () => Reply) => Promise<Reply>);
type Sent = {
  slot: VerificationMediaSlot;
  attemptId: string;
  key: string;
  bytes: string;
  token: string | undefined;
  signal: AbortSignal;
};

const settle = () =>
  new Promise<void>(resolve => setImmediate(() => resolve()));
function deferred() {
  let release!: (reply?: Reply) => void;
  const gate = new Promise<Reply | undefined>(resolve => (release = resolve));
  const scripted = async (normal: () => Reply) => (await gate) ?? normal();
  return { scripted, release };
}

// The api and this phone's disk, as far as an identity check goes
function world() {
  const server = {
    attempt: null as DriverVerificationAttempt | null,
    held: new Map<VerificationMediaSlot, string>(),
    nextStatus: 'pending_capture' as DriverVerificationAttempt['status'],
    offline: false,
    started: 0,
    calls: [] as string[],
    bodies: [] as unknown[],
    sent: [] as Sent[],
    script: new Map<string, Scripted[]>(),
  };
  const on = (route: string, ...replies: Scripted[]) =>
    server.script.set(route, replies);

  async function answer(route: string, normal: () => Reply): Promise<Reply> {
    if (server.offline) throw new TypeError('Network request failed');
    const scripted = server.script.get(route)?.shift();
    if (scripted === 'lost') {
      normal();
      throw new TypeError('Network request failed');
    }
    if (typeof scripted === 'function') return scripted(normal);
    return scripted ?? normal();
  }

  function handle(route: string, body: unknown): Reply {
    const attempt = server.attempt;
    if (route === 'GET verification')
      return attempt ? { status: 200, body: attempt } : { status: 404 };
    if (route === 'POST verification') {
      if (attempt?.status === 'pending_capture')
        return {
          status: 409,
          body: { code: 'VERIFICATION_IN_PROGRESS', attempt },
        };
      server.attempt = attemptOf(++server.started, server.nextStatus);
      server.held.clear();
      return { status: 201, body: server.attempt };
    }
    server.bodies.push(body);
    if (attempt?.status !== 'pending_capture')
      return {
        status: 409,
        body: { code: 'VERIFICATION_NOT_OPEN', attempt },
      };
    const missing = (
      ['national_id', 'driving_licence', 'selfie_video'] as const
    ).filter(slot => !server.held.has(slot));
    if (missing.length)
      return {
        status: 409,
        body: { code: 'VERIFICATION_MEDIA_INCOMPLETE', missing },
      };
    server.attempt = { ...attempt, status: 'submitted' };
    return { status: 200, body: server.attempt };
  }

  const fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace('http://api.test', '');
    server.calls.push(`${init.method} ${path}`);
    const route =
      path === '/auth/refresh'
        ? 'refresh'
        : `${init.method} ${
            path.endsWith('/submit') ? 'submit' : 'verification'
          }`;
    const { status, body } = await answer(route, () =>
      route === 'refresh'
        ? {
            status: 200,
            body: { accessToken: 'access-2', refreshToken: 'r'.repeat(43) },
          }
        : handle(route, init.body ? JSON.parse(init.body as string) : null),
    );
    return {
      status,
      text: async () => (body === undefined ? '' : JSON.stringify(body)),
    };
  }) as unknown as typeof globalThis.fetch;

  const disk = new Map<string, string>();
  const crash = new Set<keyof CaptureFiles>();
  let fatal: keyof CaptureFiles | undefined;
  const dieAt = (op: keyof CaptureFiles) => (fatal = op);
  const revive = () => {
    fatal = undefined;
    crash.clear();
  };
  const step = (op: keyof CaptureFiles) => {
    // The process is gone: nothing is written after this, not even by a catch
    if (op === fatal)
      for (const o of ['writeManifest', 'keep', 'remove', 'discard'] as const)
        crash.add(o);
    if (crash.has(op)) throw new Error(`${op} failed`);
  };
  const files: CaptureFiles = {
    readManifest: () => disk.get('manifest'),
    writeManifest: json => {
      step('writeManifest');
      disk.set('manifest', json);
    },
    keep: (slot, uri) => {
      step('keep');
      disk.set(slot, disk.get(uri)!);
      disk.delete(uri);
    },
    size: slot => disk.get(slot)?.length ?? 0,
    remove: slot => {
      step('remove');
      disk.delete(slot);
    },
    discard: uri => {
      step('discard');
      disk.delete(uri);
    },
    wipe: () => {
      step('wipe');
      for (const k of [...disk.keys()])
        if (!k.startsWith('file:')) disk.delete(k);
    },
    sweepCamera: () => {
      step('sweepCamera');
      for (const k of [...disk.keys()])
        if (k.startsWith('file:///cache/Camera/')) disk.delete(k);
    },
    async upload(slot, url, init: CaptureUpload) {
      const bytes = disk.get(slot)!;
      const id = url.split('/').at(-3)!;
      server.sent.push({
        slot,
        attemptId: id,
        key: init.headers[IDEMPOTENCY_KEY_HEADER],
        bytes,
        token: init.headers.authorization,
        signal: init.signal,
      });
      const { status, body } = await answer(`PUT ${slot}`, () => {
        server.held.set(slot, bytes);
        return { status: 204 };
      });
      return { status, text: body === undefined ? '' : JSON.stringify(body) };
    },
  };

  let epoch = 0;
  const live = () => {
    const at = epoch;
    return () => at === epoch;
  };
  let refreshToken: string | undefined = 'r'.repeat(43);
  const api = createApi({
    baseUrl: 'http://api.test',
    fetch,
    refreshToken: {
      get: async () => refreshToken,
      set: async v => {
        refreshToken = v;
      },
      clear: async () => {
        refreshToken = undefined;
      },
    },
    onSignedOut: () => undefined,
  });
  const clock = { now: T0 };
  const refreshProfile = jest.fn(async () => undefined);
  // A new service over the same disk = the app restarted
  const app = () => {
    const store = createKycStore();
    const kyc = createKyc({
      api,
      files,
      store,
      live,
      refreshProfile,
      now: () => clock.now,
    });
    // What core does on sign-out
    const signOut = () => {
      epoch++;
      kyc.clear();
    };
    return { kyc, store, signOut, state: store.getState };
  };
  let shots = 0;
  const shot = (bytes: string, type = 'image/jpeg') => {
    const uri = `file:///tmp/${++shots}`;
    disk.set(uri, bytes);
    return { uri, type };
  };
  // What the phone still keeps, camera files included
  const kept = () => [...disk.keys()].sort();
  const manifest = () => JSON.parse(disk.get('manifest')!);
  const sent = () => server.sent.map(s => [s.slot, s.bytes]);
  return {
    server,
    on,
    disk,
    crash,
    dieAt,
    revive,
    files,
    clock,
    refreshProfile,
    app,
    shot,
    kept,
    manifest,
    sent,
  };
}

// Signed in as A with an open attempt
async function started(w = world()) {
  const a = w.app();
  a.kyc.open(userA);
  await a.kyc.start();
  return { w, ...a };
}
const take = (
  kyc: Kyc,
  slot: VerificationMediaSlot,
  capture: { uri: string; type: string; licenceQrText?: string },
) => kyc.addCapture(attemptId(1), slot, capture);
async function takeAll(w: ReturnType<typeof world>, kyc: Kyc) {
  take(kyc, 'national_id', w.shot('id'));
  take(kyc, 'driving_licence', {
    ...w.shot('licence'),
    licenceQrText: 'QR-1',
  });
  take(kyc, 'selfie_video', w.shot('video', 'video/mp4'));
  await kyc.upload();
}

it('uploads the three captures, deletes each, submits and re-reads the profile', async () => {
  const { w, kyc, state } = await started();
  expect(state().attempt).toEqual(attemptOf(1));

  await takeAll(w, kyc);

  expect(w.sent()).toEqual([
    ['national_id', 'id'],
    ['driving_licence', 'licence'],
    ['selfie_video', 'video'],
  ]);
  expect(w.server.sent.every(s => s.attemptId === attemptId(1))).toBe(true);
  expect(new Set(w.server.sent.map(s => s.key)).size).toBe(3);
  expect(w.kept()).toEqual(['manifest']); // every photo is gone from the phone
  expect(state()).toMatchObject({
    slots: {
      national_id: { status: 'uploaded', error: null },
      driving_licence: { status: 'uploaded', error: null },
      selfie_video: { status: 'uploaded', error: null },
    },
    hasLicenceQr: true,
  });
  expect(w.refreshProfile).not.toHaveBeenCalled();

  await kyc.submit();

  expect(w.server.bodies).toEqual([{ licenceQrText: 'QR-1' }]);
  expect(state()).toMatchObject({
    attempt: { status: 'submitted' },
    slots: { national_id: { status: 'empty' } },
    hasLicenceQr: false,
  });
  expect(w.kept()).toEqual([]);
  expect(w.refreshProfile).toHaveBeenCalledTimes(1);
});

it('retries a lost 204 with the same key', async () => {
  const { w, kyc, state } = await started();
  w.on('PUT national_id', 'lost');
  take(kyc, 'national_id', w.shot('id'));
  await settle();
  expect(state().slots.national_id).toEqual({
    status: 'waiting',
    error: 'OFFLINE',
  });
  expect(w.kept()).toEqual(['manifest', 'national_id']);

  await kyc.upload();

  expect(w.server.sent.map(s => s.key)).toEqual([
    w.server.sent[0].key,
    w.server.sent[0].key,
  ]);
  expect(state().slots.national_id).toEqual({
    status: 'uploaded',
    error: null,
  });
});

it('sends a retake under a new key, and ignores the late 204 for the old photo', async () => {
  const { w, kyc, state } = await started();
  const first = deferred();
  const second = deferred();
  w.on('PUT national_id', first.scripted, second.scripted);
  take(kyc, 'national_id', w.shot('old'));
  await settle();
  expect(state().slots.national_id.status).toBe('uploading');

  expect(take(kyc, 'national_id', w.shot('new'))).toBe(true);
  expect(w.server.sent[0].signal.aborted).toBe(true);
  first.release({ status: 204 }); // a transport that did not stop in time
  await settle();

  expect(w.sent()).toEqual([
    ['national_id', 'old'],
    ['national_id', 'new'],
  ]);
  expect(w.server.sent[1].key).not.toBe(w.server.sent[0].key);
  expect(state().slots.national_id.status).toBe('uploading');
  expect(w.kept()).toEqual(['manifest', 'national_id']);
  second.release();
  await settle();
  expect(state().slots.national_id.status).toBe('uploaded');
  expect(w.kept()).toEqual(['manifest']);
});

it('refreshes the session after a 401 mid-upload and sends the same file again', async () => {
  const { w, kyc, state } = await started();
  w.on('PUT national_id', { status: 401 });
  take(kyc, 'national_id', w.shot('id'));
  await kyc.upload();

  expect(w.server.calls).toContain('POST /auth/refresh');
  expect(w.server.sent.map(s => s.token)).toEqual([
    undefined,
    'Bearer access-2',
  ]);
  expect(w.server.sent[1].key).toBe(w.server.sent[0].key);
  expect(state().slots.national_id.status).toBe('uploaded');
});

it('does not send the old key with the new file when a retake happens during the 401 refresh', async () => {
  const { w, kyc } = await started();
  const refresh = deferred();
  w.on('PUT national_id', { status: 401 });
  w.on('refresh', refresh.scripted);
  take(kyc, 'national_id', w.shot('old'));
  await settle();
  take(kyc, 'national_id', w.shot('new'));
  refresh.release();
  await settle();

  expect(w.sent()).toEqual([
    ['national_id', 'old'],
    ['national_id', 'new'],
  ]);
  expect(w.server.sent[1].key).not.toBe(w.server.sent[0].key);
});

it.each([
  [400, undefined, 'HTTP_400'],
  [413, { code: 'MEDIA_TOO_LARGE' }, 'MEDIA_TOO_LARGE'],
  [415, { code: 'MEDIA_TYPE_UNSUPPORTED' }, 'MEDIA_TYPE_UNSUPPORTED'],
  [422, undefined, 'HTTP_422'],
])(
  'deletes a capture the server refuses (%i) and asks for a new one',
  async (status, body, error) => {
    const { w, kyc, state } = await started();
    w.on('PUT national_id', { status, body });
    take(kyc, 'national_id', w.shot('id'));
    await settle();

    expect(state().slots.national_id).toEqual({ status: 'empty', error });
    expect(w.kept()).toEqual(['manifest']);
    await kyc.upload();
    await kyc.refresh();
    expect(w.server.sent).toHaveLength(1);
  },
);

it.each([
  [401, 'HTTP_401'],
  [403, 'HTTP_403'],
  [408, 'HTTP_408'],
  [409, 'HTTP_409'],
  [429, 'HTTP_429'],
  [500, 'HTTP_500'],
  [503, 'HTTP_503'],
])(
  'keeps a capture through %i, stops there, and sends on reconnect',
  async (status, error) => {
    const { w, kyc, state } = await started();
    if (status === 401) w.on('refresh', { status: 503 }); // can't renew: still not the capture's fault
    w.on('PUT national_id', { status });
    take(kyc, 'national_id', w.shot('id'));
    take(kyc, 'selfie_video', w.shot('video', 'video/mp4'));
    await settle();

    expect(state().slots.national_id).toEqual({
      status: 'waiting',
      // a 401 whose refresh could not be done reads as offline, like every request
      error: status === 401 ? 'OFFLINE' : error,
    });
    expect(state().slots.selfie_video.status).toBe('waiting');
    expect(w.server.sent).toHaveLength(1);

    await kyc.refresh();

    expect(w.server.sent.slice(1).map(s => s.slot)).toEqual([
      'national_id',
      'selfie_video',
    ]);
    expect(w.server.sent[1].key).toBe(w.server.sent[0].key);
    expect(state().slots.national_id.status).toBe('uploaded');
  },
);

it('keeps everything while offline and sends on reconnect', async () => {
  const { w, kyc, state } = await started();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();
  await kyc.refresh();
  expect(state().attempt).toEqual(attemptOf(1));
  expect(state().slots.national_id).toEqual({
    status: 'waiting',
    error: 'OFFLINE',
  });

  w.server.offline = false;
  await kyc.refresh();
  expect(state().slots.national_id.status).toBe('uploaded');
});

it.each([
  [404, undefined],
  [409, { code: 'VERIFICATION_NOT_OPEN' }],
])(
  're-reads the attempt when an upload answers %i, and drops a closed one',
  async (status, body) => {
    const { w, kyc, state } = await started();
    w.on('PUT national_id', { status, body });
    w.server.attempt = attemptOf(1, 'expired');
    take(kyc, 'national_id', w.shot('id'));
    await kyc.upload();

    expect(state().attempt?.status).toBe('expired');
    expect(state().slots.national_id).toEqual({ status: 'empty', error: null });
    expect(w.kept()).toEqual([]);
  },
);

it('asks again, under a new key, for a capture the server says is missing', async () => {
  const { w, kyc, state } = await started();
  await takeAll(w, kyc);
  w.server.held.delete('national_id');

  await expect(kyc.submit()).rejects.toMatchObject({ status: 409 });
  expect(state().slots.national_id).toEqual({ status: 'empty', error: null });
  expect(state().slots.selfie_video.status).toBe('uploaded');
  expect(w.manifest().slots.national_id).toBeUndefined();

  take(kyc, 'national_id', w.shot('id again'));
  await kyc.upload();
  expect(w.server.sent.at(-1)!.key).not.toBe(w.server.sent[0].key);
  await kyc.submit();
  expect(state().attempt?.status).toBe('submitted');
});

it('adopts the attempt when the answer to start was lost', async () => {
  const w = world();
  const { kyc, state } = w.app();
  kyc.open(userA);
  w.on('POST verification', 'lost');
  await expect(kyc.start()).rejects.toEqual(new ApiError(0, null));
  expect(state().attempt).toBeNull();

  await kyc.start();

  expect(state().attempt).toEqual(attemptOf(1));
  expect(w.server.started).toBe(1);
  expect(take(kyc, 'national_id', w.shot('id'))).toBe(true);
});

it.each([
  { status: 429, body: { code: 'VERIFICATION_ATTEMPT_LIMIT' } },
  { status: 409, body: { code: 'VERIFICATION_NOT_OPEN' } },
  { status: 409, body: { attempt: { id: 'not an attempt' } } },
])('gives the caller a refused start ($status)', async reply => {
  const w = world();
  const { kyc, state } = w.app();
  kyc.open(userA);
  w.on('POST verification', reply);
  await expect(kyc.start()).rejects.toMatchObject(reply);
  expect(state().attempt).toBeNull();
  expect(w.refreshProfile).toHaveBeenCalledTimes(reply.status === 409 ? 1 : 0);
});

it('re-reads the profile when the attempt comes back already approved', async () => {
  const w = world();
  w.server.nextStatus = 'approved';
  const { kyc, state } = w.app();
  kyc.open(userA);
  await kyc.start();
  expect(state().attempt?.status).toBe('approved');
  expect(w.refreshProfile).toHaveBeenCalledTimes(1);
  expect(take(kyc, 'national_id', w.shot('id'))).toBe(false);
});

it('finishes a submit whose answer was lost when it is retried', async () => {
  const { w, kyc, state } = await started();
  await takeAll(w, kyc);
  w.on('POST submit', 'lost');
  await expect(kyc.submit()).rejects.toEqual(new ApiError(0, null));
  expect(state().attempt?.status).toBe('pending_capture');

  await expect(kyc.submit()).resolves.toBeUndefined();

  expect(state().attempt?.status).toBe('submitted');
  expect(w.kept()).toEqual([]);
  expect(w.refreshProfile).toHaveBeenCalledTimes(1);
});

it('applies a submit refused because the attempt expired, and still tells the caller', async () => {
  const { w, kyc, state } = await started();
  await takeAll(w, kyc);
  w.server.attempt = attemptOf(1, 'expired');

  await expect(kyc.submit()).rejects.toMatchObject({ status: 409 });

  expect(state().attempt?.status).toBe('expired');
  expect(w.kept()).toEqual([]);
  expect(w.refreshProfile).toHaveBeenCalledTimes(1);
});

it('keeps the captures when submit fails for another reason', async () => {
  const { w, kyc, state } = await started();
  await takeAll(w, kyc);
  w.on('POST submit', { status: 500 });
  await expect(kyc.submit()).rejects.toMatchObject({ status: 500 });
  expect(state().slots.national_id.status).toBe('uploaded');
  expect(w.manifest().licenceQrText).toBe('QR-1');
});

it('does not reopen the attempt from a GET sent before the submit', async () => {
  const { w, kyc, state } = await started();
  await takeAll(w, kyc);
  const get = deferred();
  const before = w.server.attempt!;
  w.on('GET verification', get.scripted);
  const refreshed = kyc.refresh();
  await settle();
  await kyc.submit();

  get.release({ status: 200, body: before });
  await refreshed;

  expect(state().attempt?.status).toBe('submitted');
  expect(w.kept()).toEqual([]);
});

it('drops the captures when the server reports another attempt', async () => {
  const { w, kyc, state } = await started();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();
  w.server.offline = false;
  w.server.attempt = attemptOf(2);

  await kyc.refresh();

  expect(state().attempt).toEqual(attemptOf(2));
  expect(state().slots.national_id).toEqual({ status: 'empty', error: null });
  expect(w.kept()).toEqual(['manifest']);
  expect(w.server.sent).toHaveLength(1); // the offline try only
});

it('restores the captures after a restart and sends the waiting ones', async () => {
  const { w, kyc } = await started();
  take(kyc, 'driving_licence', { ...w.shot('licence'), licenceQrText: 'QR-1' });
  await kyc.upload();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();

  const again = w.app();
  again.kyc.open(userA);
  expect(again.state()).toMatchObject({
    attempt: attemptOf(1),
    slots: {
      national_id: { status: 'waiting', error: null },
      driving_licence: { status: 'uploaded', error: null },
      selfie_video: { status: 'empty', error: null },
    },
    hasLicenceQr: true,
  });
  w.server.offline = false;
  await again.kyc.refresh();
  expect(again.state().slots.national_id.status).toBe('uploaded');
});

it.each(['remove', 'writeManifest', 'keep'] as const)(
  'never sends the old photo under the new key when the app dies at %s during a retake',
  async op => {
    const { w, kyc } = await started();
    w.server.offline = true;
    take(kyc, 'national_id', w.shot('old'));
    await settle();
    const oldKey = w.server.sent[0].key;
    w.dieAt(op);
    expect(() => take(kyc, 'national_id', w.shot('new'))).toThrow();
    w.revive();
    w.server.offline = false;
    w.server.sent.length = 0;

    const again = w.app();
    again.kyc.open(userA);
    await again.kyc.refresh();

    for (const s of w.server.sent)
      expect([s.bytes, s.key === oldKey]).toEqual(['old', true]);
    expect(again.state().slots.national_id.status).toBe(
      op === 'remove' ? 'uploaded' : 'empty',
    );
  },
);

it("wipes another account's captures on open", async () => {
  const { w, kyc } = await started();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();

  const other = w.app();
  other.kyc.open(userB);

  expect(w.kept()).toEqual([]);
  expect(other.state().attempt).toBeNull();
});

it('wipes an old manifest on open, with no network', async () => {
  const { w, kyc } = await started();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();
  const calls = w.server.calls.length;
  w.clock.now = T0 + HOUR; // as old as the attempt's own lifetime: still kept
  w.app().kyc.open(userA);
  expect(w.kept()).toEqual(['manifest', 'national_id']);

  w.clock.now = T0 + HOUR + 1;
  const again = w.app();
  again.kyc.open(userA);

  expect(w.kept()).toEqual([]);
  expect(again.state().attempt).toBeNull();
  expect(w.server.calls).toHaveLength(calls);
});

it('re-applies the age rule on refresh, even offline', async () => {
  const { w, kyc, state } = await started();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();
  w.clock.now = T0 + HOUR + 1;

  await kyc.refresh();

  expect(state().attempt).toBeNull();
  expect(w.kept()).toEqual([]);
});

const saved = {
  userId: userA,
  savedAt: T0,
  attempt: attemptOf(1),
  slots: { national_id: { type: 'image/jpeg', key: 'k', uploaded: false } },
};
it.each([
  '{',
  'null',
  '{}',
  JSON.stringify({ ...saved, savedAt: 'yesterday' }),
  JSON.stringify({ ...saved, attempt: { id: 'x' } }),
  JSON.stringify({ ...saved, attempt: attemptOf(1, 'submitted') }),
  JSON.stringify({ ...saved, slots: null }),
  JSON.stringify({ ...saved, slots: { national_id: { uploaded: false } } }),
])('wipes a manifest it cannot trust: %s', manifest => {
  const w = world();
  w.disk.set('manifest', manifest);
  w.disk.set('national_id', 'id');
  const { kyc, state } = w.app();
  kyc.open(userA);
  expect(w.kept()).toEqual([]);
  expect(state().attempt).toBeNull();
});

it('drops the run in flight, wipes and ignores the late answer on sign-out', async () => {
  const { w, kyc, state, signOut } = await started();
  const upload = deferred();
  w.on('PUT national_id', upload.scripted);
  take(kyc, 'national_id', w.shot('id'));
  take(kyc, 'selfie_video', w.shot('video', 'video/mp4'));
  await settle();

  signOut();
  expect(w.server.sent[0].signal.aborted).toBe(true);
  expect(w.kept()).toEqual([]);
  upload.release({ status: 204 });
  await settle();

  expect(w.kept()).toEqual([]);
  expect(state()).toMatchObject({
    attempt: null,
    slots: { national_id: { status: 'empty', error: null } },
  });
  expect(w.server.sent).toHaveLength(1);
});

it("sends nothing of the next account's from the previous account's run", async () => {
  const { w, kyc, signOut } = await started();
  const first = deferred();
  const second = deferred();
  w.on('PUT national_id', first.scripted, second.scripted);
  take(kyc, 'national_id', w.shot('a'));
  await settle();
  signOut();

  w.server.attempt = null;
  kyc.open(userB);
  await kyc.start();
  kyc.addCapture(attemptId(2), 'national_id', w.shot('b'));
  await settle();
  first.release({ status: 204 });
  await settle();

  expect(w.sent()).toEqual([
    ['national_id', 'a'],
    ['national_id', 'b'],
  ]);
  second.release();
});

it('ignores a start answered after sign-out', async () => {
  const w = world();
  const { kyc, state, signOut } = w.app();
  kyc.open(userA);
  const post = deferred();
  w.on('POST verification', post.scripted);
  const starting = kyc.start();
  await settle();
  signOut();
  post.release();
  await starting;
  expect(state().attempt).toBeNull();
  expect(w.kept()).toEqual([]);
});

it('ignores a submit answered after sign-out', async () => {
  const { w, kyc, state, signOut } = await started();
  await takeAll(w, kyc);
  const post = deferred();
  w.on('POST submit', post.scripted);
  const submitting = kyc.submit();
  await settle();
  signOut();
  post.release();
  await submitting;
  expect(state().attempt).toBeNull();
  expect(w.refreshProfile).not.toHaveBeenCalled();
});

it('ignores a GET answered after the flow was cleared', async () => {
  const { w, kyc, state } = await started();
  const get = deferred();
  w.on('GET verification', get.scripted);
  const refreshed = kyc.refresh();
  await settle();
  kyc.clear(); // the driver is no longer pending
  kyc.open(userA);
  get.release();
  await refreshed;
  expect(state().attempt).toBeNull();
  expect(w.kept()).toEqual([]);
});

it('discards a photo that arrives after sign-out or for another attempt', async () => {
  const { w, kyc, state, signOut } = await started();
  expect(kyc.addCapture(attemptId(9), 'national_id', w.shot('x'))).toBe(false);
  expect(w.kept()).toEqual(['manifest']);
  expect(state().slots.national_id.status).toBe('empty');

  signOut();
  expect(take(kyc, 'national_id', w.shot('id'))).toBe(false);
  expect(w.kept()).toEqual([]);
  expect(w.server.sent).toEqual([]);
});

it('never lets a file system error block sign-out, and wipes on the next open', async () => {
  const { w, kyc, state, signOut } = await started();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();
  w.crash.add('wipe');

  expect(signOut).not.toThrow();
  expect(state().attempt).toBeNull();
  expect(state().slots.national_id.status).toBe('empty');

  w.crash.clear();
  kyc.open(userB);
  expect(w.kept()).toEqual([]);
});

// What a killed process left in the camera's own folder
const leftover = 'file:///cache/Camera/left.jpg';

it('sweeps the camera folder on open, although the saved captures are good', async () => {
  const { w, kyc } = await started();
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await settle();
  w.disk.set(leftover, 'x');

  w.app().kyc.open(userA);

  expect(w.kept()).toEqual(['manifest', 'national_id']);
});

it('does not sweep on a second open of the same user: a capture may be running', async () => {
  const { w, kyc } = await started();
  w.disk.set(leftover, 'x');
  kyc.open(userA);
  expect(w.disk.has(leftover)).toBe(true);
});

it.each([
  ['clear', async (_: ReturnType<typeof world>, kyc: Kyc) => kyc.clear()],
  [
    'a closed attempt',
    async (w: ReturnType<typeof world>, kyc: Kyc) => {
      w.server.attempt = attemptOf(1, 'rejected');
      await kyc.refresh();
    },
  ],
  [
    'a new attempt',
    async (w: ReturnType<typeof world>, kyc: Kyc) => {
      w.server.attempt = attemptOf(2);
      await kyc.refresh();
    },
  ],
])('sweeps the camera folder on %s', async (_, close) => {
  const { w, kyc } = await started();
  w.disk.set(leftover, 'x');
  await close(w, kyc);
  expect(w.disk.has(leftover)).toBe(false);
});

it.each(['wipe', 'sweepCamera'] as const)(
  'still does the other delete, and never throws, when %s fails',
  async failing => {
    const { w, kyc, signOut } = await started();
    w.server.offline = true;
    take(kyc, 'national_id', w.shot('id'));
    await settle();
    w.disk.set(leftover, 'x');
    w.crash.add(failing);

    const left = failing === 'wipe' ? ['manifest', 'national_id'] : [leftover];
    expect(signOut).not.toThrow();
    expect(w.kept()).toEqual(left); // before open, which sweeps on its own
    expect(() => kyc.open(userB)).not.toThrow();
    expect(w.kept()).toEqual(left);
  },
);

it.each(['', 'a\nb', 'x'.repeat(2049)])(
  'drops licence QR text the server would refuse, and keeps the photo (%#)',
  async licenceQrText => {
    const { w, kyc, state } = await started();
    await takeAll(w, kyc);
    take(kyc, 'driving_licence', { ...w.shot('licence 2'), licenceQrText });
    await kyc.upload();
    expect(state().hasLicenceQr).toBe(false);
    expect(state().slots.driving_licence.status).toBe('uploaded');
    await kyc.submit();
    expect(w.server.bodies).toEqual([{}]);
  },
);

const MIB = 1024 * 1024;
it.each([
  ['national_id', 0, 'MEDIA_EMPTY'],
  ['national_id', 5 * MIB + 1, 'MEDIA_TOO_LARGE'],
  ['selfie_video', 15 * MIB + 1, 'MEDIA_TOO_LARGE'],
] as const)(
  'refuses a %s of %i bytes on the phone',
  async (slot, size, error) => {
    const { w, kyc, state } = await started();
    expect(take(kyc, slot, w.shot('x'.repeat(size)))).toBe(false);
    await settle();
    expect(state().slots[slot]).toEqual({ status: 'empty', error });
    expect(w.server.sent).toEqual([]);
    expect(w.kept()).toEqual(['manifest']);
  },
);

it.each([
  ['the next account', userB, 2],
  ['the same account again', userA, 1],
])(
  'sends no submit that began before a sign-out, for %s',
  async (_, user, n) => {
    const { w, kyc, signOut } = await started();
    const upload = deferred();
    w.on('PUT national_id', upload.scripted);
    take(kyc, 'national_id', w.shot('a'));
    const submitting = kyc.submit();
    await settle();
    signOut();
    if (user === userB) w.server.attempt = null;
    kyc.open(user);
    await kyc.start();
    for (const slot of ['national_id', 'driving_licence'] as const)
      kyc.addCapture(attemptId(n), slot, w.shot(slot));
    kyc.addCapture(attemptId(n), 'selfie_video', w.shot('v', 'video/mp4'));
    await kyc.upload();

    upload.release();
    await expect(submitting).resolves.toBeUndefined();

    expect(w.server.bodies).toEqual([]);
    expect(w.server.attempt).toMatchObject({ status: 'pending_capture' });
  },
);

it('does not submit another attempt that replaced the one during the upload', async () => {
  const { w, kyc } = await started();
  const upload = deferred();
  w.on('PUT national_id', upload.scripted);
  take(kyc, 'national_id', w.shot('a'));
  const submitting = kyc.submit();
  await settle();
  w.server.attempt = attemptOf(2);
  const refreshed = kyc.refresh();
  await settle();
  upload.release();

  await expect(submitting).rejects.toMatchObject(notOpen);
  await refreshed;
  expect(w.server.bodies).toEqual([]);
});

const incomplete = (...missing: VerificationMediaSlot[]) => ({
  status: 409,
  body: { code: 'VERIFICATION_MEDIA_INCOMPLETE', missing },
});

it.each([
  [{ status: 429 }, 'HTTP_429'],
  ['lost', 'OFFLINE'],
] as const)(
  'submits nothing while a retake is still waiting (%j)',
  async (reply, error) => {
    const { w, kyc, state } = await started();
    await takeAll(w, kyc);
    w.on('PUT national_id', reply, reply);
    take(kyc, 'national_id', w.shot('retake'));
    await settle();

    await expect(kyc.submit()).rejects.toMatchObject(incomplete('national_id'));

    expect(w.server.bodies).toEqual([]);
    expect(state().slots.national_id).toEqual({ status: 'waiting', error });
    expect(w.kept()).toEqual(['manifest', 'national_id']);
    expect(w.refreshProfile).not.toHaveBeenCalled();
  },
);

it('submits nothing after a refused retake, although the server still holds the older capture', async () => {
  const { w, kyc, state } = await started();
  await takeAll(w, kyc);
  w.on('PUT national_id', { status: 413, body: { code: 'MEDIA_TOO_LARGE' } });
  take(kyc, 'national_id', w.shot('retake'));
  await settle();

  await expect(kyc.submit()).rejects.toMatchObject(incomplete('national_id'));

  expect(w.server.held.get('national_id')).toBe('id');
  expect(w.server.bodies).toEqual([]);
  expect(state().slots.national_id).toEqual({
    status: 'empty',
    error: 'MEDIA_TOO_LARGE',
  });
});

it.each([true, false])(
  'submits nothing after a retake that broke off half way (restart: %s)',
  async restart => {
    const w = world();
    const first = await started(w);
    await takeAll(w, first.kyc);
    if (restart) w.dieAt('keep');
    else w.crash.add('keep');
    expect(() => take(first.kyc, 'national_id', w.shot('new'))).toThrow();
    w.revive();
    let { kyc } = first;
    if (restart) {
      kyc = w.app().kyc;
      kyc.open(userA);
    }

    await expect(kyc.submit()).rejects.toMatchObject(incomplete('national_id'));
    expect(w.server.bodies).toEqual([]);
  },
);

it('goes on to the next capture after one is refused, in the same run', async () => {
  const { w, kyc, state } = await started();
  const upload = deferred();
  w.on('PUT national_id', upload.scripted);
  take(kyc, 'national_id', w.shot('id'));
  take(kyc, 'selfie_video', w.shot('video', 'video/mp4'));
  upload.release({ status: 413, body: { code: 'MEDIA_TOO_LARGE' } });
  await settle();

  expect(w.sent()).toEqual([
    ['national_id', 'id'],
    ['selfie_video', 'video'],
  ]);
  expect(state().slots).toMatchObject({
    national_id: { status: 'empty', error: 'MEDIA_TOO_LARGE' },
    selfie_video: { status: 'uploaded', error: null },
  });
});

it.each(['start', 'submit'] as const)(
  're-reads the profile before %s gives back a 409 without an attempt',
  async action => {
    const w = world();
    const a = w.app();
    a.kyc.open(userA);
    if (action === 'submit') {
      await a.kyc.start();
      await takeAll(w, a.kyc);
    }
    const body = {
      code: 'VERIFICATION_NOT_OPEN',
      verification: 'suspended',
    };
    w.on(action === 'start' ? 'POST verification' : 'POST submit', {
      status: 409,
      body,
    });
    const order: string[] = [];
    w.refreshProfile.mockImplementation(async () => {
      await settle();
      order.push('profile');
    });

    await a.kyc[action]().catch(err => {
      expect(err).toMatchObject({ status: 409, body });
      order.push('threw');
    });

    expect(order).toEqual(['profile', 'threw']);
  },
);

// Matched as plain objects: toEqual on two Errors compares the message only, never the body
const notOpen = { status: 409, body: { code: 'VERIFICATION_NOT_OPEN' } };
const cameraFiles = (w: ReturnType<typeof world>) =>
  w.kept().filter(name => name.startsWith('file:'));

it.each(['remove', 'writeManifest', 'keep'] as const)(
  'deletes the camera file and empties the slot when %s fails during a capture',
  async op => {
    const { w, kyc, state } = await started();
    w.server.offline = true;
    take(kyc, 'national_id', w.shot('old'));
    await settle();
    w.crash.add(op);

    expect(() => take(kyc, 'national_id', w.shot('new'))).toThrow(
      `${op} failed`,
    );

    expect(cameraFiles(w)).toEqual([]);
    expect(state().slots.national_id).toEqual({ status: 'empty', error: null });
    if (op !== 'writeManifest')
      expect(w.manifest().slots.national_id).toBeUndefined();
    w.revive();
    w.server.offline = false;
    w.server.sent.length = 0;
    await kyc.upload();
    expect(w.server.sent).toEqual([]);
  },
);

it('reports the first error when the camera file cannot be deleted either', async () => {
  const { w, kyc } = await started();
  w.crash.add('keep');
  w.crash.add('discard');
  expect(() => take(kyc, 'national_id', w.shot('id'))).toThrow('keep failed');
});

it.each(['remove', 'writeManifest'] as const)(
  'shows a capture as uploaded when %s fails after its 204, and tidies up later',
  async op => {
    const { w, kyc, state } = await started();
    const upload = deferred();
    w.on('PUT national_id', upload.scripted);
    take(kyc, 'national_id', w.shot('id'));
    take(kyc, 'selfie_video', w.shot('video', 'video/mp4'));
    await settle();
    w.crash.add(op);
    upload.release();
    await settle();

    expect(state().slots).toMatchObject({
      national_id: { status: 'uploaded' },
      selfie_video: { status: 'uploaded' },
    });
    w.revive();
    await kyc.upload();
    expect(w.kept()).toEqual(['manifest']);
    expect(w.manifest().slots).toMatchObject({
      national_id: { uploaded: true },
      selfie_video: { uploaded: true },
    });
    expect(w.server.sent).toHaveLength(2);
  },
);

it.each(['remove', 'writeManifest'] as const)(
  'still asks for a new capture when %s fails after a refusal',
  async op => {
    const { w, kyc, state } = await started();
    const upload = deferred();
    w.on('PUT national_id', upload.scripted);
    take(kyc, 'national_id', w.shot('id'));
    await settle();
    w.crash.add(op);
    upload.release({ status: 413, body: { code: 'MEDIA_TOO_LARGE' } });
    await settle();

    expect(state().slots.national_id).toEqual({
      status: 'empty',
      error: 'MEDIA_TOO_LARGE',
    });
  },
);

it.each([
  ['expired', 409],
  ['expired', 404],
] as const)(
  'rejects a submit when the attempt turns %s during the upload (%i)',
  async (status, answer) => {
    const { w, kyc } = await started();
    const upload = deferred();
    w.on('PUT national_id', upload.scripted);
    take(kyc, 'national_id', w.shot('id'));
    const submitting = kyc.submit();
    await settle();
    w.server.attempt = attemptOf(1, status);
    upload.release({
      status: answer,
      body: { code: 'VERIFICATION_NOT_OPEN' },
    });

    await expect(submitting).rejects.toMatchObject(notOpen);
    expect(w.server.bodies).toEqual([]);
  },
);

it('stays quiet when the attempt turns out submitted during the upload', async () => {
  const { w, kyc, state } = await started();
  const upload = deferred();
  w.on('PUT national_id', upload.scripted);
  take(kyc, 'national_id', w.shot('id'));
  const submitting = kyc.submit();
  await settle();
  w.server.attempt = attemptOf(1, 'submitted');
  upload.release({ status: 409, body: { code: 'VERIFICATION_NOT_OPEN' } });

  await expect(submitting).resolves.toBeUndefined();
  expect(state().attempt?.status).toBe('submitted');
  expect(w.server.bodies).toEqual([]);
});

it('rejects a submit with no open attempt', async () => {
  const w = world();
  const { kyc } = w.app();
  kyc.open(userA);
  await expect(kyc.submit()).rejects.toMatchObject(notOpen);
  expect(w.server.bodies).toEqual([]);
});

it('asks again for a capture the system deleted, even when the manifest cannot be saved', async () => {
  const w = world();
  const { kyc, state } = await started(w);
  w.server.offline = true;
  take(kyc, 'national_id', w.shot('id'));
  await kyc.upload();
  w.disk.delete('national_id');
  w.crash.add('writeManifest');

  await kyc.upload();

  expect(state().slots.national_id.status).toBe('empty');
});
