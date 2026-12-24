import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { adminDriverStateSchema, DRIVER_UPDATED_EVENT, OFFER_UPDATED_EVENT, RIDE_UPDATED_EVENT, offerSchema, type ActiveRides, type Point, type Quote, type Ride, type TokenPair } from '@lern/contracts';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { MatchingService } from '../src/matching/matching.service';
import { OutboxService } from '../src/outbox/outbox.service';
import { RidesService } from '../src/rides/rides.service';
import { MatchingQueue } from '../src/shared/queue/matching-queue';
import { type Actor, bootApp, signIn, uniquePhone } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { offer } from './support/offers';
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

// No ids named and no driver position
const NOTHING_HELD = { held: { rider: null, driver: null, offer: null }, connectivity: null };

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

  it('refuses to guess when reserved or on_trip has no backing row: 409 DRIVER_BUSY, nothing written', async () => {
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

describe('busy driver intervention', () => {
  const pickup = { lat: 13.36, lng: 103.86 };
  async function busy(stage: 'reserved' | 'assigned' | 'arrived') {
    const d = await driver();
    const rider = await signIn(app);
    const trip = { pickup, dropoff: { lat: pickup.lat + 0.03, lng: pickup.lng }, vehicleType: 'remork' };
    const quote = (await http().post('/quotes').set(rider.auth).send(trip).expect(201)).body as Quote;
    const ride = (await http().post('/rides').set(rider.auth).send({ quoteId: quote.id }).expect(201)).body as Ride;
    const id = await offer(app, d, ride.id);
    const accept = () => http().post(`/offers/${id}/accept`).set(d.auth);
    const step = (action: string) => http().post(`/rides/${ride.id}/${action}`).set(d.auth);
    if (stage !== 'reserved') await accept().expect(200);
    if (stage === 'arrived') await step('arrive').expect(200);
    const read = async () => (await http().get(`/rides/${ride.id}`).set(rider.auth).expect(200)).body as Ride;
    const events = () => sql(
      `SELECT seq, e.status, actor_id, staff_actor_id, cancel_reason FROM ride_events e JOIN rides r ON r.id = e.ride_id
       WHERE ride_id = $1 AND actor = 'admin'`, [ride.id],
    );
    const offered = () => sql('SELECT driver_id, status FROM ride_offers WHERE ride_id = $1 ORDER BY created_at', [ride.id]);
    return { d, rider, ride, id, accept, step, read, events, offered };
  }

  // Suspend delivery to inspect the committed rows, including their transaction and intended audience.
  async function inspect(run: (kick: jest.SpyInstance, sync: jest.SpyInstance) => Promise<void>) {
    const outbox = app.get(OutboxService);
    await outbox.onModuleDestroy();
    const kick = jest.spyOn(outbox, 'kick');
    const sync = jest.spyOn(app.get(MatchingQueue), 'sync');
    try {
      await run(kick, sync);
    } finally {
      kick.mockRestore();
      sync.mockRestore();
      outbox.onModuleInit();
    }
  }
  const announcements = (driverId: string) => sql<{ topic: string; recipients: string[]; payload: unknown }[]>(
    `SELECT topic, recipients, payload FROM outbox_events o JOIN drivers d ON d.xmin = o.xmin
     JOIN admin_audit_log a ON a.xmin = d.xmin AND a.target_id = d.user_id::text WHERE d.user_id = $1 ORDER BY topic`, [driverId],
  );

  it('cancels only the reservation, replays once and recovers a lost redispatch through the sweep', async () => {
    const { d, ride, id, read, offered, events } = await busy('reserved');
    const s = await staffFor('suspend');
    const key = randomUUID();
    const suspend = () => act(s, 'suspend', d.id, {}, key);
    const pendingOffer = offerSchema.parse(((await http().get('/me/active-ride').set(d.auth).expect(200)).body as ActiveRides).offer);
    await inspect(async (kick, sync) => {
      sync.mockRejectedValueOnce(new Error('queue unavailable'));
      await using gate = await lockTable(db(), 'admin_audit_log', 'EXCLUSIVE');
      const pending = suspend().then((r) => r);
      await gate.arrived(1);
      expect(kick).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      await gate.release();
      const res = await pending;
      expect([res.status, res.body]).toEqual([200, { verification: 'suspended', availability: 'offline' }]);
      const replay = await suspend();
      expect([replay.status, replay.body]).toEqual([200, res.body]);
      expect(kick).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledWith(ride.id);
      const rows = await announcements(d.id);
      expect(rows).toEqual([
        { topic: DRIVER_UPDATED_EVENT, recipients: [d.id], payload: {} },
        { topic: OFFER_UPDATED_EVENT, recipients: [d.id], payload: { ...pendingOffer, id, rideId: ride.id, status: 'cancelled' } },
      ]);
      expect(offerSchema.parse(rows[1].payload).fare).toEqual(ride.fare);
    });
    expect(await read()).toEqual(ride);
    expect(await events()).toEqual([]);
    expect(await audit(d.id)).toHaveLength(1);
    expect(await offered()).toEqual([{ driver_id: d.id, status: 'cancelled' }]);
    await http().get('/me/active-ride').set(d.auth).expect(200, { rider: null, driver: null, offer: null, ...NOTHING_HELD });
    const next = await bareDriver('verified', 'available');
    await sql(`INSERT INTO driver_locations (driver_id, position, recorded_at)
               VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, now())`, [next, pickup.lng, pickup.lat]);
    await app.get(MatchingService).sweep();
    expect(await offered()).toEqual([{ driver_id: d.id, status: 'cancelled' }, { driver_id: next, status: 'pending' }]);
  });

  it.each(['assigned', 'arrived'] as const)('bans an %s driver with one attributed cancellation and no debit', async (stage) => {
    const { d, rider, ride, read, events } = await busy(stage);
    const s = await staffFor('ban');
    const key = randomUUID();
    const ban = () => act(s, 'ban', d.id, { reason: 'private note' }, key);
    const version = stage === 'assigned' ? 3 : 4;
    const cancelled = { ...ride, status: 'cancelled', version };
    await inspect(async (kick, sync) => {
      const res = await ban();
      expect([res.status, res.body]).toEqual([200, { verification: 'banned', availability: 'offline' }]);
      expect((await ban()).body).toEqual(res.body);
      expect(kick).toHaveBeenCalledTimes(1);
      expect(sync).not.toHaveBeenCalled();
      expect(await announcements(d.id)).toEqual([
        { topic: DRIVER_UPDATED_EVENT, recipients: [d.id], payload: {} },
        { topic: RIDE_UPDATED_EVENT, recipients: [rider.id, d.id], payload: cancelled },
      ]);
    });
    expect(await read()).toEqual(cancelled);
    expect(await events()).toEqual([{ seq: version, status: 'cancelled', actor_id: null, staff_actor_id: s.id, cancel_reason: 'driver_restricted' }]);
    expect(await audit(d.id)).toMatchObject([{ staffUserId: s.id, reason: 'private note', before: { availability: 'on_trip' }, after: { availability: 'offline' } }]);
    expect(await sql('SELECT 1 FROM driver_ledger_entries WHERE ride_id = $1', [ride.id])).toEqual([]);
    await http().get('/me/active-ride').set(rider.auth).expect(200, { rider: null, driver: null, offer: null, ...NOTHING_HELD });
  });

  it.each(['reserved', 'assigned'] as const)('rolls back all %s effects when audit fails', async (stage) => {
    const { d, read, events, offered } = await busy(stage);
    const s = await staffFor('ban');
    const before = async () => [await state(d.id), await moves(d.id), await read(), await offered(), await audit(d.id)];
    const initial = await before();
    await inspect(async (kick, sync) => {
      const append = jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        expect((await act(s, 'ban', d.id, { reason: 'safety' })).status).toBe(500);
      } finally {
        append.mockRestore();
      }
      expect(kick).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      expect(await sql('SELECT 1 FROM outbox_events WHERE $1 = ANY(recipients)', [d.id])).toEqual([]);
    });
    expect(await before()).toEqual(initial);
    expect(await events()).toEqual([]);
  });

  it('keeps a live reservation on denied or malformed intervention, including a forged participant reason', async () => {
    const { d, rider, ride, offered, read } = await busy('reserved');
    expect((await act(await staffFor('suspend'), 'ban', d.id, { reason: 'r' })).status).toBe(403);
    expect((await act(await staffFor('ban'), 'ban', d.id, { reason: ' ' })).status).toBe(400);
    await http().post(`/rides/${ride.id}/cancel`).set(rider.auth).send({ reason: 'driver_restricted' }).expect(400);
    expect(await read()).toEqual(ride);
    expect(await offered()).toEqual([{ driver_id: d.id, status: 'pending' }]);
    expect(await audit(d.id)).toEqual([]);
    expect(await state(d.id)).toEqual({ verification: 'verified', availability: 'reserved' });
  });

  it.each(['reserved', 'assigned'] as const)('fails closed if %s work survives a stale availability change', async (stage) => {
    const { d, read, offered } = await busy(stage);
    const original = await read();
    const offers = await offered();
    await setState(d.id, 'verified', 'available');
    const res = await act(await staffFor('suspend'), 'suspend', d.id);
    expect([res.status, res.body]).toEqual([409, conflict('DRIVER_BUSY', { verification: 'verified', availability: 'available' })]);
    expect(await read()).toEqual(original);
    expect(await offered()).toEqual(offers);
    expect(await audit(d.id)).toEqual([]);
    expect(await state(d.id)).toEqual({ verification: 'verified', availability: 'available' });
  });

  it('guards the assigned driver and pre-start status in the ride write itself', async () => {
    const { d, ride, read, step, events } = await busy('arrived');
    const s = await staffFor('ban');
    const cancel = (target: string) => db().transaction((m) => app.get(RidesService).cancelForRestriction(m, ride.id, target, s.id));
    expect(await cancel(await bareDriver())).toBe(false);
    await step('start').expect(200);
    expect(await cancel(d.id)).toBe(false);
    expect(await read()).toEqual({ ...ride, status: 'in_progress', version: 4 });
    expect(await events()).toEqual([]);
  });

  it('keeps a replacement offer when the original reservation changes under the ride lock', async () => {
    const { d, id, ride, offered } = await busy('reserved');
    const next = await bareDriver('verified', 'reserved');
    const s = await staffFor('suspend');
    await using gate = await lockTable(db(), 'rides', 'ACCESS SHARE');
    await gate.manager.query('SELECT id FROM rides WHERE id = $1 FOR UPDATE', [ride.id]);
    const pending = act(s, 'suspend', d.id).then((r) => r);
    await gate.arrived(1);
    // Simulate redispatch with the original driver's availability still stale.
    await gate.manager.query(`UPDATE ride_offers SET status = 'expired', responded_at = now() WHERE id = $1`, [id]);
    await gate.manager.query(
      `INSERT INTO ride_offers (ride_id, driver_id, distance_m, expires_at) VALUES ($1, $2, 0, now() + interval '15 seconds')`,
      [ride.id, next],
    );
    await gate.release();
    const res = await pending;
    expect([res.status, res.body]).toEqual([409, conflict('DRIVER_BUSY', { verification: 'verified', availability: 'reserved' })]);
    expect(await offered()).toEqual([{ driver_id: d.id, status: 'expired' }, { driver_id: next, status: 'pending' }]);
    expect(await audit(d.id)).toEqual([]);
  });

  it('does not dispatch a terminal ride when withdrawing an overdue reservation', async () => {
    const { d, rider, id, ride, offered } = await busy('reserved');
    await sql(`UPDATE ride_offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await http().post(`/rides/${ride.id}/cancel`).set(rider.auth).send({ reason: 'other' }).expect(200);
    const s = await staffFor('ban');
    await inspect(async (kick, sync) => {
      expect((await act(s, 'ban', d.id, { reason: 'safety' })).status).toBe(200);
      expect(await offered()).toEqual([{ driver_id: d.id, status: 'cancelled' }]);
      expect(kick).toHaveBeenCalledTimes(1);
      expect(sync).not.toHaveBeenCalled();
    });
  });

  // Hold the first writer after its row update. The second must wait at the ride, even when the
  // first has not committed the change from pending to assigned yet.
  beforeAll(async () => {
    await Promise.all(Array.from({ length: 6 }, () => sql('SELECT 1')));
    await sql(`CREATE FUNCTION gate_start() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(7102); RETURN NEW; END $$;
      CREATE TRIGGER gate_start AFTER UPDATE ON rides FOR EACH ROW WHEN (NEW.status = 'in_progress') EXECUTE FUNCTION gate_start()`);
  });

  it.each([true, false])('serializes suspend against accept (staff first = %s)', async (staffFirst) => {
    const { d, ride, accept, read, offered, events } = await busy('reserved');
    const s = await staffFor('suspend');
    const suspend = () => act(s, 'suspend', d.id);
    await using gate = await lockTable(db(), staffFirst ? 'admin_audit_log' : 'driver_availability_events', 'EXCLUSIVE');
    const first = (staffFirst ? suspend() : accept()).then((r) => r);
    await gate.arrived(1);
    const second = (staffFirst ? accept() : suspend()).then((r) => r);
    await gate.arrived(2);
    await gate.release();
    const results = await Promise.all([first, second]);
    const [admin, driverResponse] = staffFirst ? results : results.reverse();
    expect(admin.status).toBe(200);
    expect(driverResponse.status).toBe(staffFirst ? 409 : 200);
    if (staffFirst) expect(driverResponse.body).toMatchObject({ code: 'INVALID_TRANSITION', offer: { status: 'cancelled' } });
    expect(await state(d.id)).toEqual({ verification: 'suspended', availability: 'offline' });
    expect(await audit(d.id)).toHaveLength(1);
    expect(await offered()).toEqual([{ driver_id: d.id, status: staffFirst ? 'cancelled' : 'accepted' }]);
    expect(await read()).toEqual(staffFirst ? ride : { ...ride, status: 'cancelled', version: 3 });
    expect(await events()).toEqual(staffFirst ? [] : [{ seq: 3, status: 'cancelled', actor_id: null, staff_actor_id: s.id, cancel_reason: 'driver_restricted' }]);
  });

  it.each([true, false])('serializes ban against start (staff first = %s)', async (staffFirst) => {
    const { d, rider, ride, step, read, events } = await busy('arrived');
    const s = await staffFor('ban');
    const ban = () => act(s, 'ban', d.id, { reason: 'safety' });
    await using gate = await lockTable(db(), 'admin_audit_log', 'EXCLUSIVE');
    await gate.manager.query('SELECT pg_advisory_xact_lock(7102)');
    const first = (staffFirst ? ban() : step('start')).then((r) => r);
    await gate.arrived(1);
    const second = (staffFirst ? step('start') : ban()).then((r) => r);
    await gate.arrived(2);
    await gate.release();
    const [winner, loser] = await Promise.all([first, second]);
    expect([winner.status, loser.status]).toEqual([200, 409]);
    const current = { ...ride, status: staffFirst ? 'cancelled' : 'in_progress', version: 4 };
    expect(await read()).toEqual(current);
    if (staffFirst) {
      expect(loser.body).toMatchObject({ code: 'INVALID_TRANSITION', ride: current });
      expect(await state(d.id)).toEqual({ verification: 'banned', availability: 'offline' });
      expect(await events()).toMatchObject([{ seq: 4, staff_actor_id: s.id }]);
      expect(await audit(d.id)).toHaveLength(1);
    } else {
      const unchanged = { verification: 'verified', availability: 'on_trip' };
      expect(loser.body).toEqual(conflict('DRIVER_IN_PROGRESS', unchanged));
      expect(await state(d.id)).toEqual(unchanged);
      expect(await events()).toEqual([]);
      expect(await audit(d.id)).toEqual([]);
      await http().post(`/rides/${ride.id}/cancel`).set(rider.auth).send({ reason: 'other' }).expect(409);
      await step('complete').expect(200);
      expect((await ban()).status).toBe(200);
    }
  });

  it.each(['decline', 'expiry'])('serializes %s before a restriction without an offer/driver lock cycle', async (action) => {
    const { d, id, offered, ride, read } = await busy('reserved');
    const s = await staffFor('ban');
    if (action === 'expiry') await sql(`UPDATE ride_offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await using gate = await lockTable(db(), 'driver_availability_events', 'EXCLUSIVE');
    const release = action === 'expiry'
      ? app.get(MatchingService).expire(id)
      : http().post(`/offers/${id}/decline`).set(d.auth).expect(200).then((r) => r);
    await gate.arrived(1);
    const ban = act(s, 'ban', d.id, { reason: 'safety' }).then((r) => r);
    await gate.arrived(2);
    const blocked = await sql(`SELECT 1 FROM pg_stat_activity a JOIN pg_stat_activity b ON b.pid = ANY(pg_blocking_pids(a.pid))
      WHERE a.datname = current_database() AND a.wait_event_type = 'Lock' AND b.wait_event_type = 'Lock'`);
    await gate.release();
    const [, res] = await Promise.all([release, ban]);
    expect(blocked).toHaveLength(1);
    expect(res.status).toBe(200);
    expect(await state(d.id)).toEqual({ verification: 'banned', availability: 'offline' });
    expect(await offered()).toEqual([{ driver_id: d.id, status: action === 'expiry' ? 'expired' : 'declined' }]);
    expect(await read()).toEqual(ride);
  });
});
