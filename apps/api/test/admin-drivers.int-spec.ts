import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { adminDriverStateSchema, DRIVER_UPDATED_EVENT, type Point, type Quote, type Ride, type TokenPair } from '@lern/contracts';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { MatchingService } from '../src/matching/matching.service';
import { OutboxService } from '../src/outbox/outbox.service';
import { type Actor, bootApp, signIn, uniquePhone } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// Staff suspend, unsuspend and ban a driver (M7.A6a1). Driver states are seeded by SQL.
let app: INestApplication<App>;
let url: string;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const { send, superAdmin, staffWithPerms } = staffHelpers(() => app);
type Step = 'suspend' | 'unsuspend' | 'ban';
const PERMISSION = { suspend: 'drivers.suspend', unsuspend: 'drivers.unsuspend', ban: 'drivers.ban' } as const;
const act = (s: Staff, step: Step, userId: string, body?: object, key?: string) => send(s, 'post', `/admin/drivers/${userId}/${step}`, body, key);
const staffFor = (step: Step) => staffWithPerms(PERMISSION[step]);

// A driver row only, for tests that never act as the driver
async function bareDriver(verification = 'verified', availability = 'offline'): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [await uniquePhone(app)]);
  await sql(`INSERT INTO drivers (user_id, vehicle_type, plate, verification, availability) VALUES ($1, 'remork', 'PP 1A-0001', $2, $3)`, [
    id,
    verification,
    availability,
  ]);
  return id;
}
// A driver who can sign in, with a token that carries the driver role
async function driver(verification = 'verified', availability = 'offline'): Promise<Actor> {
  const a = await signIn(app);
  await http().post('/drivers/me').set(a.auth).send({ vehicleType: 'remork', plate: 'PP 1A-0001' }).expect(HttpStatus.CREATED);
  await setState(a.id, verification, availability);
  const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
  return { ...a, tokens, auth: { authorization: `Bearer ${tokens.accessToken}` } };
}
const setState = (id: string, verification: string, availability: string) =>
  sql('UPDATE drivers SET verification = $2, availability = $3 WHERE user_id = $1', [id, verification, availability]);
const state = async (id: string) =>
  (await sql<{ verification: string; availability: string }[]>('SELECT verification, availability FROM drivers WHERE user_id = $1', [id]))[0];
const moves = (id: string) =>
  sql<{ action: string; from: string; to: string }[]>(
    'SELECT action, from_state AS from, to_state AS to FROM driver_availability_events WHERE driver_id = $1 ORDER BY id',
    [id],
  );
const audit = (id: string) =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id AS "staffUserId", action, permission, target_type AS "targetType", target_id AS "targetId", reason, before, after
     FROM admin_audit_log WHERE target_type = 'driver' AND target_id = $1 ORDER BY id`,
    [id],
  );
const conflict = (code: string, extra: object) => ({ statusCode: HttpStatus.CONFLICT, code, message: expect.any(String) as string, ...extra });

// A connected socket recording every driver:updated; after a sentinel row, take(n) returns everything the test caused
const sockets: Socket[] = [];
async function listen(a: Actor) {
  const socket = io(url, { auth: { token: a.tokens.accessToken }, transports: ['websocket'], reconnection: false });
  sockets.push(socket);
  const events: unknown[] = [];
  socket.on(DRIVER_UPDATED_EVENT, (e) => events.push(e));
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('connect_error', reject));
  return async (n: number) => {
    await sql(`INSERT INTO outbox_events (topic, recipients, payload) VALUES ($1, ARRAY[$2]::uuid[], '{"sentinel":true}')`, [DRIVER_UPDATED_EVENT, a.id]);
    app.get(OutboxService).kick();
    for (const end = Date.now() + 2000; events.length < n; ) {
      if (Date.now() > end) throw new Error(`${events.length} of ${n} events`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return events;
  };
}

beforeAll(async () => {
  // Own database: the race gates count lock waiters database-wide
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  url = await app.getUrl();
});
afterEach(() => sockets.splice(0).forEach((s) => s.disconnect()));
afterAll(() => app.close());

describe('moves', () => {
  it('suspends a verified available driver: offline by admin_stop, announced and audited in one go', async () => {
    const d = await driver('verified', 'available');
    const events = await listen(d);
    const s = await staffFor('suspend');
    const res = await act(s, 'suspend', d.id, { reason: 'internal: complaints under review' });
    expect([res.status, adminDriverStateSchema.parse(res.body)]).toEqual([HttpStatus.OK, { verification: 'suspended', availability: 'offline' }]);
    expect(await state(d.id)).toEqual({ verification: 'suspended', availability: 'offline' });
    expect(await moves(d.id)).toEqual([{ action: 'admin_stop', from: 'available', to: 'offline' }]);
    expect(await events(2)).toEqual([{}, { sentinel: true }]);
    expect(await audit(d.id)).toEqual([
      {
        staffUserId: s.id,
        action: 'driver.suspend',
        permission: 'drivers.suspend',
        targetType: 'driver',
        targetId: d.id,
        reason: 'internal: complaints under review',
        before: { verification: 'verified', availability: 'available' },
        after: { verification: 'suspended', availability: 'offline' },
      },
    ]);
  });

  it('suspends an offline driver without a body and moves nothing', async () => {
    const d = await bareDriver();
    expect((await act(await staffFor('suspend'), 'suspend', d)).body).toEqual({ verification: 'suspended', availability: 'offline' });
    expect(await moves(d)).toEqual([]);
    expect((await audit(d))[0]).toMatchObject({ reason: null });
  });

  it('unsuspends a suspended driver and leaves availability alone', async () => {
    const d = await driver('suspended', 'offline');
    const events = await listen(d);
    const s = await staffFor('unsuspend');
    const res = await act(s, 'unsuspend', d.id, {});
    expect([res.status, res.body]).toEqual([HttpStatus.OK, { verification: 'verified', availability: 'offline' }]);
    expect(await state(d.id)).toEqual({ verification: 'verified', availability: 'offline' });
    expect(await moves(d.id)).toEqual([]);
    expect(await events(2)).toEqual([{}, { sentinel: true }]);
    expect(await audit(d.id)).toEqual([
      expect.objectContaining({
        staffUserId: s.id,
        action: 'driver.unsuspend',
        permission: 'drivers.unsuspend',
        reason: null,
        before: { verification: 'suspended', availability: 'offline' },
        after: { verification: 'verified', availability: 'offline' },
      }),
    ]);
  });

  it.each([
    ['pending', 'offline'],
    ['verified', 'offline'],
    ['verified', 'available'],
    ['suspended', 'offline'],
  ])('bans a %s %s driver with the reason in the audit', async (verification, availability) => {
    const d = await bareDriver(verification, availability);
    const s = await staffFor('ban');
    const res = await act(s, 'ban', d, { reason: 'Fake licence' });
    expect([res.status, res.body]).toEqual([HttpStatus.OK, { verification: 'banned', availability: 'offline' }]);
    expect(await state(d)).toEqual({ verification: 'banned', availability: 'offline' });
    expect(await moves(d)).toEqual(availability === 'available' ? [{ action: 'admin_stop', from: 'available', to: 'offline' }] : []);
    expect(await audit(d)).toEqual([
      expect.objectContaining({
        action: 'driver.ban',
        permission: 'drivers.ban',
        reason: 'Fake licence',
        before: { verification, availability },
        after: { verification: 'banned', availability: 'offline' },
      }),
    ]);
  });

  it('commits the ban, admin_stop, audit and driver notification in the same transaction', async () => {
    const d = await bareDriver('verified', 'available');
    // Pause delivery so the worker cannot claim and delete the notification before inspection.
    const outbox = app.get(OutboxService);
    await outbox.onModuleDestroy();
    try {
      expect((await act(await staffFor('ban'), 'ban', d, { reason: 'fraud' })).status).toBe(HttpStatus.OK);
      expect(await sql(
        `SELECT o.topic, o.recipients, o.payload FROM drivers d
         JOIN driver_availability_events e ON e.driver_id = d.user_id AND e.xmin = d.xmin
         JOIN admin_audit_log a ON a.target_id = d.user_id::text AND a.xmin = d.xmin
         JOIN outbox_events o ON o.xmin = d.xmin WHERE d.user_id = $1`, [d],
      )).toEqual([{ topic: DRIVER_UPDATED_EVENT, recipients: [d], payload: {} }]);
    } finally {
      outbox.onModuleInit();
    }
  });

  it.each<Step>(['suspend', 'unsuspend', 'ban'])('replays %s with the same Idempotency-Key only once', async (step) => {
    const d = step === 'unsuspend' ? await bareDriver('suspended') : await bareDriver('verified', 'available');
    const s = await staffFor(step);
    const key = randomUUID();
    const run = () => act(s, step, d, { reason: 'r' }, key);
    const first = await run();
    expect(first.status).toBe(HttpStatus.OK);
    const again = await run();
    expect([again.status, again.body]).toEqual([HttpStatus.OK, first.body]);
    expect(await moves(d)).toHaveLength(step === 'unsuspend' ? 0 : 1);
    expect(await audit(d)).toHaveLength(1);
  });
});

describe('conflicts', () => {
  it.each<[Step, string]>([
    ['suspend', 'suspended'],
    ['suspend', 'pending'],
    ['suspend', 'banned'],
    ['unsuspend', 'verified'],
    ['unsuspend', 'pending'],
    ['unsuspend', 'banned'],
    ['ban', 'banned'],
  ])('refuses to %s a %s driver: 409 DRIVER_STATE with the snapshot, nothing written', async (step, verification) => {
    const d = await bareDriver(verification);
    const res = await act(await staffFor(step), step, d, { reason: 'r' });
    expect([res.status, res.body]).toEqual([HttpStatus.CONFLICT, conflict('DRIVER_STATE', { verification, availability: 'offline' })]);
    expect(await state(d)).toEqual({ verification, availability: 'offline' });
    expect(await audit(d)).toEqual([]);
  });

  it('refuses to suspend or ban a driver holding an offer or on a trip: 409 DRIVER_BUSY, nothing written', async () => {
    const d = await driver();
    const events = await listen(d);
    for (const step of ['suspend', 'ban'] as const) {
      for (const availability of ['reserved', 'on_trip']) {
        await setState(d.id, 'verified', availability);
        const res = await act(await staffFor(step), step, d.id, { reason: 'r' });
        expect([step, res.status, res.body]).toEqual([step, HttpStatus.CONFLICT, conflict('DRIVER_BUSY', { verification: 'verified', availability })]);
        expect(await state(d.id)).toEqual({ verification: 'verified', availability });
      }
    }
    expect(await moves(d.id)).toEqual([]);
    expect(await audit(d.id)).toEqual([]);
    expect(await events(1)).toEqual([{ sentinel: true }]);
  });
});

describe('authority', () => {
  it('requires a staff session on every route', async () => {
    const d = await bareDriver();
    for (const step of ['suspend', 'unsuspend', 'ban']) {
      await http().post(`/admin/drivers/${d}/${step}`).send({ reason: 'r' }).expect(HttpStatus.UNAUTHORIZED);
    }
  });

  it('uses the staff transaction for the driver lookup', async () => {
    const d = await bareDriver();
    const s = await staffFor('suspend');
    await using gate = await lockTable(db(), 'drivers');
    const pending = act(s, 'suspend', d).then((r) => r);
    await gate.arrived(1);
    const locks = await sql(`SELECT 1 FROM pg_locks lookup JOIN pg_locks staff USING (pid)
      WHERE lookup.relation = 'drivers'::regclass AND NOT lookup.granted
        AND staff.relation = 'staff_users'::regclass AND staff.mode = 'RowShareLock' AND staff.granted`);
    await gate.release();
    expect((await pending).status).toBe(HttpStatus.OK);
    expect(locks).toHaveLength(1);
  });

  it('refuses a suspend if the role is revoked after the guard passes', async () => {
    const d = await bareDriver();
    const s = await staffFor('suspend');
    await using gate = await lockTable(db(), 'staff_users', 'EXCLUSIVE');
    const pending = act(s, 'suspend', d).then((r) => r);
    await gate.arrived(1);
    await gate.manager.query('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [s.id]);
    await gate.release();
    expect((await pending).status).toBe(HttpStatus.FORBIDDEN);
    expect(await state(d)).toEqual({ verification: 'verified', availability: 'offline' });
    expect(await audit(d)).toEqual([]);
  });

  it('is 403 without the step’s own permission, and writes nothing', async () => {
    const d = await bareDriver();
    const viewer = await staffWithPerms('drivers.view', 'drivers.verify');
    for (const step of ['suspend', 'unsuspend', 'ban'] as const) {
      expect([step, (await act(viewer, step, d, { reason: 'r' })).status]).toEqual([step, HttpStatus.FORBIDDEN]);
    }
    expect((await act(await staffFor('suspend'), 'ban', d, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect(await state(d)).toEqual({ verification: 'verified', availability: 'offline' });
    expect(await audit(d)).toEqual([]);
  });

  it('keeps staff off their own driver account, super admin included', async () => {
    const d = await bareDriver();
    const s = await staffWithPerms('drivers.suspend', 'drivers.unsuspend', 'drivers.ban');
    for (const who of [s, await superAdmin()]) {
      await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [who.id, d]);
      expect((await act(who, 'suspend', d.toUpperCase())).status).toBe(HttpStatus.FORBIDDEN);
      expect((await act(who, 'unsuspend', d)).status).toBe(HttpStatus.FORBIDDEN);
      expect((await act(who, 'ban', d, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
      await sql('UPDATE staff_users SET linked_user_id = NULL WHERE id = $1', [who.id]);
    }
    expect(await state(d)).toEqual({ verification: 'verified', availability: 'offline' });
    expect(await audit(d)).toEqual([]);
  });

  it('needs a written reason to ban', async () => {
    const d = await bareDriver();
    const s = await staffFor('ban');
    // Validation precedes the state check, even though audit also rejects missing reasons.
    expect((await act(s, 'ban', await bareDriver('banned'), {})).status).toBe(HttpStatus.BAD_REQUEST);
    for (const body of [undefined, {}, { reason: '' }, { reason: '   ' }]) {
      expect([body, (await act(s, 'ban', d, body)).status]).toEqual([body, HttpStatus.BAD_REQUEST]);
    }
    expect(await state(d)).toEqual({ verification: 'verified', availability: 'offline' });
  });

  it.each<Step>(['suspend', 'unsuspend', 'ban'])('%s answers unknown and non-driver users with the same 404', async (step) => {
    const s = await staffFor(step);
    const [{ id: rider }] = await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [await uniquePhone(app)]);
    const unknown = await act(s, step, randomUUID(), { reason: 'r' });
    const notDriver = await act(s, step, rider, { reason: 'r' });
    expect([unknown.status, notDriver.status]).toEqual([HttpStatus.NOT_FOUND, HttpStatus.NOT_FOUND]);
    expect(notDriver.body).toEqual(unknown.body);
    expect((await act(s, step, 'not-a-uuid', { reason: 'r' })).status).toBe(HttpStatus.BAD_REQUEST);
  });
});

// Each gate holds a write after the first racer has locked the driver. Plain reads still see the old state.
describe('race', () => {
  const ROUNDS = 10;
  beforeAll(() => Promise.all(Array.from({ length: 6 }, () => sql('SELECT 1'))));

  it(`never leaves a banned driver reserved when a ban meets the matcher (${ROUNDS} rounds)`, async () => {
    const s = await staffFor('ban');
    const rider = await signIn(app);
    const pickup: Point = { lat: 11.56, lng: 104.92 };
    for (let round = 0; round < ROUNDS; round++) {
      const d = await bareDriver('verified', 'available');
      await sql(
        `INSERT INTO driver_locations (driver_id, position, recorded_at)
         VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, now())`,
        [d, pickup.lng, pickup.lat + 0.002],
      );
      const trip = { pickup, dropoff: { lat: pickup.lat + 0.03, lng: pickup.lng }, vehicleType: 'remork' };
      const quote = (await http().post('/quotes').set(rider.auth).send(trip).expect(HttpStatus.CREATED)).body as Quote;
      const ride = (await http().post('/rides').set(rider.auth).send({ quoteId: quote.id }).expect(HttpStatus.CREATED)).body as Ride;
      const ban = () => act(s, 'ban', d, { reason: 'fraud' }, randomUUID()).then((r) => r);
      const match = () => app.get(MatchingService).sync(ride.id);
      const matcherFirst = round % 2 === 1;
      await using gate = await lockTable(db(), matcherFirst ? 'ride_offers' : 'admin_audit_log', 'EXCLUSIVE');
      const reservation = matcherFirst ? match() : undefined;
      if (matcherFirst) await gate.arrived(1);
      const pendingBan = ban();
      // A ban waits behind the reservation. In reverse order SKIP LOCKED must finish before the ban commits.
      await gate.arrived(matcherFirst ? 2 : 1);
      if (!matcherFirst) await match();
      await gate.release();
      const [res] = await Promise.all([pendingBan, reservation]);
      const offers = await sql<{ driverId: string; status: string }[]>(
        'SELECT driver_id AS "driverId", status FROM ride_offers WHERE ride_id = $1',
        [ride.id],
      );
      if (!matcherFirst) {
        expect(res.status).toBe(HttpStatus.OK);
        expect([await state(d), offers]).toEqual([{ verification: 'banned', availability: 'offline' }, []]);
      } else {
        expect([res.status, res.body]).toEqual([HttpStatus.CONFLICT, conflict('DRIVER_BUSY', { verification: 'verified', availability: 'reserved' })]);
        expect([await state(d), offers]).toEqual([{ verification: 'verified', availability: 'reserved' }, [{ driverId: d, status: 'pending' }]]);
      }
      await sql(`UPDATE rides SET status = 'cancelled', cancel_reason = 'changed_mind' WHERE id = $1`, [ride.id]);
    }
  });

  // The driver's go_online reads `verified` before its guarded move; the suspend may commit in between
  it(`never leaves a suspended driver available when a suspend meets go_online (${ROUNDS} rounds)`, async () => {
    const s = await staffFor('suspend');
    const d = await driver();
    for (let round = 0; round < ROUNDS; round++) {
      await setState(d.id, 'verified', 'offline');
      await using gate = await lockTable(db(), 'admin_audit_log', 'EXCLUSIVE');
      const suspend = act(s, 'suspend', d.id, {}, randomUUID()).then((r) => r);
      await gate.arrived(1);
      const online = http().put('/drivers/me/availability').set(d.auth).set('idempotency-key', randomUUID()).send({ online: true }).then((r) => r);
      await gate.arrived(2);
      await gate.release();
      const [admin, driverResponse] = await Promise.all([suspend, online]);
      expect([admin.status, admin.body]).toEqual([HttpStatus.OK, { verification: 'suspended', availability: 'offline' }]);
      expect(await state(d.id)).toEqual({ verification: 'suspended', availability: 'offline' });
      expect(driverResponse.status).toBe(HttpStatus.FORBIDDEN);
      expect(driverResponse.body).toMatchObject({ verification: 'suspended' });
    }
  });
});
