// A push registration belongs to a sign-in (M9.21). Each "phone" is its own signIn().
import type { TokenPair } from '@lern/contracts';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import { setTimeout as after } from 'node:timers/promises';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { DeviceTokensService } from '../src/notifications/device-tokens.service';
import { type Actor, bootApp, signIn } from './support/actors';
import { holdLock, lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { staffHelpers } from './support/staff';

let app: INestApplication<App>;
let db: DataSource;
const { send, staffWithPerms } = staffHelpers(() => app);
const http = () => request(app.getHttpServer());

const newToken = () => `fcm-${randomUUID()}`;
const put = (a: Pick<Actor, 'auth'>, token: string, locale: 'en' | 'km' = 'en') =>
  http().put('/me/device-token').set(a.auth).send({ token, platform: 'android', locale });
const register = async (a: Actor) => {
  const token = newToken();
  await put(a, token).expect(204);
  return token;
};
const logout = ({ refreshToken }: TokenPair) => http().post('/auth/logout').send({ refreshToken });
const refresh = ({ refreshToken }: TokenPair) => http().post('/auth/refresh').send({ refreshToken });
const bearer = (accessToken: string) => ({ auth: { authorization: `Bearer ${accessToken}` } });
const sid = (a: Actor) => app.get(JwtService).decode<{ sid: string }>(a.tokens.accessToken).sid;

const row = async (token: string) =>
  (await db.query<{ user_id: string; locale: string }[]>('SELECT user_id, locale FROM device_tokens WHERE token = $1', [token]))[0];
const owner = async (token: string) => (await row(token))?.user_id ?? null;
const owners = (...tokens: string[]) => Promise.all(tokens.map(owner));
const advisoryWaiters = () =>
  db.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'`);

// Own database: the gate counts lock waiters across the whole database
beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  db = app.get(DataSource);
  await Promise.all(Array.from({ length: 6 }, () => db.query('SELECT 1')));
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => app.close());

it("logout removes this phone's registrations only", async () => {
  const phone = await signIn(app);
  const second = await signIn(app, phone.phone);
  const other = await signIn(app);
  // FCM rotated this phone's token within the same sign-in: both belong to it
  const [old, rotated, kept, theirs] = [await register(phone), await register(phone), await register(second), await register(other)];
  await logout(phone.tokens).expect(204);
  expect(await owners(old, rotated, kept, theirs)).toEqual([null, null, phone.id, other.id]);
});

it('logout with a long-rotated refresh token still removes it, and repeats', async () => {
  const a = await signIn(app);
  const token = await register(a);
  const next = (await refresh(a.tokens).expect(200)).body as TokenPair;
  await refresh(next).expect(200);
  await logout(a.tokens).expect(204);
  expect(await owner(token)).toBeNull();
  await logout(a.tokens).expect(204);
});

it('a logout that arrives after someone else took the phone over leaves it to them', async () => {
  const [a, b] = [await signIn(app), await signIn(app)];
  const [shared, stillA] = [await register(a), await register(a)];
  await put(b, shared).expect(204);
  await logout(a.tokens).expect(204);
  // stillA is the control: the same logout does remove what is still A's
  expect(await owners(shared, stillA)).toEqual([b.id, null]);
});

it('a signed-out access token cannot register, nor take the phone back', async () => {
  const [a, b] = [await signIn(app), await signIn(app)];
  const token = await register(a);
  await logout(a.tokens).expect(204);
  await put(a, token).expect(401);
  expect(await row(token)).toBeUndefined();
  await put(b, token, 'km').expect(204);
  await put(a, token, 'en').expect(401);
  expect(await row(token)).toEqual({ user_id: b.id, locale: 'km' });
});

it('an older sign-in never takes a phone from a newer one, even after it refreshes', async () => {
  const a = await signIn(app);
  const shared = await register(a);
  const b = await signIn(app);
  await put(b, shared).expect(204);
  // A full set, so a trim that ran despite the refusal would drop the oldest
  const others: string[] = [];
  for (let i = 0; i < 5; i++) others.push(await register(a));
  const rotated = (await refresh(a.tokens).expect(200)).body as TokenPair;
  await put(bearer(rotated.accessToken), shared).expect(409);
  expect(await owner(shared)).toBe(b.id);
  expect(await owners(...others)).toEqual(others.map(() => a.id));

  const again = await signIn(app, a.phone);
  await put(again, shared).expect(204);
  expect(await owner(shared)).toBe(a.id);
});

it.each(['reused', 'expired'])('a %s refresh token ends that sign-in and its registration only', async (how) => {
  const a = await signIn(app);
  const second = await signIn(app, a.phone);
  const [token, kept] = [await register(a), await register(second)];
  if (how === 'reused') await refresh(a.tokens).expect(200);
  else await db.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE family_id = $1`, [sid(a)]);
  await refresh(a.tokens).expect(401);
  expect(await owners(token, kept)).toEqual([null, a.id]);
});

it('staff force logout removes every registration of that user, in the same transaction as the audit entry', async () => {
  const a = await signIn(app);
  const second = await signIn(app, a.phone);
  const other = await signIn(app);
  const unbound = newToken();
  await db.query(`INSERT INTO device_tokens (token, user_id, platform) VALUES ($1, $2, 'android')`, [unbound, a.id]);
  const tokens = [await register(a), await register(second), unbound, await register(other)];
  const staff = await staffWithPerms('users.force_logout');
  const key = randomUUID();
  const force = () => send(staff, 'post', `/admin/users/${a.id}/force-logout`, undefined, key);
  jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('unavailable'));
  await force().expect(500);
  expect(await owners(...tokens)).toEqual([a.id, a.id, a.id, other.id]);
  await force().expect(204);
  expect(await owners(...tokens)).toEqual([null, null, null, other.id]);
});

it('a logout that cannot remove the registration does not happen at all', async () => {
  const a = await signIn(app);
  const token = await register(a);
  jest.spyOn(app.get(DeviceTokensService), 'forgetSession').mockRejectedValueOnce(new Error('unavailable'));
  await logout(a.tokens).expect(500);
  expect(await owner(token)).toBe(a.id);
  await refresh(a.tokens).expect(200);
});

it('a sign-in whose refresh token expired cannot register, though its access token is still good', async () => {
  const a = await signIn(app);
  const [token, later] = [newToken(), newToken()];
  await put(a, token).expect(204);
  await db.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE family_id = $1`, [sid(a)]);
  await put(a, token, 'km').expect(401);
  await put(a, later).expect(401);
  expect(await row(token)).toEqual({ user_id: a.id, locale: 'en' });
  expect(await row(later)).toBeUndefined();
});

describe('races', () => {
  it('registration first: logout queues behind it and leaves nothing', async () => {
    const a = await signIn(app);
    const token = newToken();
    await using gate = await lockTable(db, 'device_tokens', 'EXCLUSIVE');
    const registering = put(a, token).then((r) => r.status);
    await gate.arrived(1);
    const leaving = logout(a.tokens).then((r) => r.status);
    await gate.arrived(2);
    const queued = await advisoryWaiters();
    await gate.release();
    expect(await Promise.all([registering, leaving])).toEqual([204, 204]);
    expect(queued).toHaveLength(1);
    expect(await owner(token)).toBeNull();
  });

  it('logout first: the registration waits, then is refused', async () => {
    const a = await signIn(app);
    const [before, token] = [await register(a), newToken()];
    await using gate = await lockTable(db, 'refresh_tokens', 'SHARE');
    const leaving = logout(a.tokens).then((r) => r.status);
    await gate.arrived(1);
    const registering = put(a, token).then((r) => r.status);
    await gate.arrived(2);
    await gate.release();
    expect(await Promise.all([leaving, registering])).toEqual([204, 401]);
    expect(await owners(before, token)).toEqual([null, null]);
  });

  it('a takeover in progress keeps the phone when the old logout waits on it', async () => {
    const [a, b] = [await signIn(app), await signIn(app)];
    const [shared, stillA] = [await register(a), await register(a)];
    await using gate = await holdLock(
      db,
      'UPDATE device_tokens SET user_id = $1, session_id = $2, session_started_at = now() WHERE token = $3',
      [b.id, sid(b), shared],
    );
    const leaving = logout(a.tokens).then((r) => r.status);
    await gate.arrived(1);
    await gate.release();
    expect(await leaving).toBe(204);
    expect(await owners(shared, stillA)).toEqual([b.id, null]);
  });

  const rowLock = (token: string) => holdLock(db, 'SELECT 1 FROM device_tokens WHERE token = $1 FOR UPDATE', [token]);

  it('a trim skips a row someone holds instead of waiting; the next registration trims it', async () => {
    const a = await signIn(app);
    const mine: string[] = [];
    for (let i = 0; i < 5; i++) mine.push(await register(a));
    const token = newToken();
    await using gate = await rowLock(mine[0]);
    const status = await Promise.race([put(a, token).then((r) => r.status), after(3000, 'waited on the trim', { ref: false })]);
    await gate.release();
    expect(status).toBe(204);
    expect(await owners(...mine, token)).toEqual(Array(6).fill(a.id));
    await register(a);
    expect(await owners(...mine)).toEqual([null, null, a.id, a.id, a.id]);
  });

  it("a registration's trim and the old sign-in's logout do not deadlock", async () => {
    const old = await signIn(app);
    const [rotated, token] = [await register(old), await register(old)];
    // Four more by hand: one over the cap with `token`, as parallel registrations can leave a user
    await db.query(
      `INSERT INTO device_tokens (token, user_id, platform) SELECT gen_random_uuid()::text, $1, 'android' FROM generate_series(1, 4)`,
      [old.id],
    );
    const fresh = await signIn(app, old.phone);
    await using gate = await rowLock(token);
    const registering = put(fresh, token).then((r) => r.status);
    await gate.arrived(1);
    const leaving = logout(old.tokens).then((r) => r.status);
    await gate.arrived(2);
    // The logout already holds the row the registration is about to trim, and is queued for the one it holds
    const free = await db.query<unknown[]>('SELECT 1 FROM device_tokens WHERE token = $1 FOR UPDATE SKIP LOCKED', [rotated]);
    await gate.release();
    expect(await Promise.all([registering, leaving])).toEqual([204, 204]);
    expect(free).toEqual([]);
    expect(await owner(rotated)).toBeNull();
    expect(await db.query<unknown[]>('SELECT session_id FROM device_tokens WHERE token = $1', [token])).toEqual([{ session_id: sid(fresh) }]);
    await refresh(old.tokens).expect(401);
  });

  it('never trims a row that changed hands after the registration began', async () => {
    const [other, a] = [await signIn(app), await signIn(app)];
    const theirs = await register(other);
    const mine: string[] = [];
    for (let i = 0; i < 5; i++) mine.push(await register(a));
    await using gate = await rowLock(theirs);
    const registering = put(a, theirs).then((r) => r.status);
    // The statement has its snapshot and waits in the upsert: mine[0] is still its oldest candidate
    await gate.arrived(1);
    await db.query('UPDATE device_tokens SET user_id = $1 WHERE token = $2', [other.id, mine[0]]);
    await gate.release();
    expect(await registering).toBe(204);
    expect(await owners(theirs, mine[0])).toEqual([a.id, other.id]);
  });

  it('force logout waits for a registration in flight and removes it too', async () => {
    const a = await signIn(app);
    const token = newToken();
    const staff = await staffWithPerms('users.force_logout');
    await using gate = await lockTable(db, 'device_tokens', 'EXCLUSIVE');
    const registering = put(a, token).then((r) => r.status);
    await gate.arrived(1);
    const acting = send(staff, 'post', `/admin/users/${a.id}/force-logout`, undefined, randomUUID()).then((r) => r.status);
    await gate.arrived(2);
    const queued = await advisoryWaiters();
    await gate.release();
    expect(await Promise.all([registering, acting])).toEqual([204, 204]);
    expect(queued).toHaveLength(1);
    expect(await owner(token)).toBeNull();
  });
});

it("refuses an access token that names no sign-in, or someone else's", async () => {
  const [a, b] = [await signIn(app), await signIn(app)];
  const token = newToken();
  const forged = (claims: object) => bearer(app.get(JwtService).sign({ sub: a.id, roles: ['rider'], ...claims }));
  await put(forged({}), token).expect(401);
  await put(forged({ sid: sid(b) }), token).expect(401);
  expect(await row(token)).toBeUndefined();
  await put(forged({ sid: sid(a) }), token).expect(204);
});

it('replays a registration made before logout without storing it again', async () => {
  const a = await signIn(app);
  const [token, key] = [newToken(), randomUUID()];
  const retry = () => put(a, token).set('Idempotency-Key', key);
  await retry().expect(204);
  await logout(a.tokens).expect(204);
  await retry().expect(204);
  expect(await row(token)).toBeUndefined();
});

it('binds a registration from before sign-ins were recorded to whoever registers it next', async () => {
  const [before, a] = [await signIn(app), await signIn(app)];
  const token = newToken();
  await db.query(`INSERT INTO device_tokens (token, user_id, platform) VALUES ($1, $2, 'android')`, [token, before.id]);
  await put(a, token).expect(204);
  expect(await db.query<unknown[]>('SELECT user_id, session_id FROM device_tokens WHERE token = $1', [token])).toEqual([
    { user_id: a.id, session_id: sid(a) },
  ]);
});
