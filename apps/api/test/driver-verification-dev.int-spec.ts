import { DRIVER_UPDATED_EVENT, driverVerificationAttemptSchema, type TokenPair } from '@lern/contracts';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { OutboxService } from '../src/outbox/outbox.service';
import { type Actor, bootApp, signIn } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';

// KYC_PROVIDER=dev: a start approves the driver at once (local development and the simulator)
let app: INestApplication<App>;
let url: string;
let databaseUrl: string;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const ROUTE = '/drivers/me/verification';
const start = (a: Actor) => http().post(ROUTE).set(a.auth).set('Idempotency-Key', randomUUID()).send({});

// A pending driver (applied, never reviewed) whose token carries the driver role
async function driver(): Promise<Actor> {
  const a = await signIn(app);
  await http().post('/drivers/me').set(a.auth).send({ vehicleType: 'moto', plate: 'PP 1A-0001' }).expect(HttpStatus.CREATED);
  const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
  return { ...a, tokens, auth: { authorization: `Bearer ${tokens.accessToken}` } };
}

const rows = (a: Actor) =>
  db().query<{ status: string; decided: boolean; decided_by: string | null }[]>(
    'SELECT status, decided_at IS NOT NULL AS decided, decided_by FROM driver_verifications WHERE driver_id = $1 ORDER BY created_at',
    [a.id],
  );
const verification = async (a: Actor) =>
  (await db().query<{ verification: string }[]>('SELECT verification FROM drivers WHERE user_id = $1', [a.id]))[0].verification;

// A connected socket recording every driver:updated; take(n) waits for the n-th one
const sockets: Socket[] = [];
const listen = async (a: Actor) => {
  const socket = io(url, { auth: { token: a.tokens.accessToken }, transports: ['websocket'], reconnection: false });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('connect_error', reject));
  const events: unknown[] = [];
  socket.on(DRIVER_UPDATED_EVENT, (e) => events.push(e));
  const take = async (n: number, ms: number) => {
    for (const end = Date.now() + ms; events.length < n; ) {
      if (Date.now() > end) throw new Error(`${events.length} of ${n} events within ${ms} ms`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return events;
  };
  return { events, take };
};
// Delivered through the outbox after everything sent before it: events up to it are everything the test caused
const sentinel = async (a: Actor) => {
  await db().query(`INSERT INTO outbox_events (topic, recipients, payload) VALUES ($1, ARRAY[$2]::uuid[], '{"sentinel":true}')`, [
    DRIVER_UPDATED_EVENT,
    a.id,
  ]);
  // Wake delivery after the insert so five race rounds do not wait for five one-second polls.
  app.get(OutboxService).kick();
};

beforeAll(async () => {
  // Own database: the race gate counts lock waiters across the whole database, and one test adds a trigger
  databaseUrl = await isolatedDatabase();
  app = await bootApp({}, { DATABASE_URL: databaseUrl, KYC_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  url = await app.getUrl();
});

afterEach(() => sockets.splice(0).forEach((s) => s.disconnect()));
afterAll(() => app.close());

it('refuses a misconfigured second API before it can serve requests alongside a local verification', async () => {
  const local = await driver();
  const other = await driver();
  const refuseBoot = async (mode?: string) => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: mode });
    try {
      const second = await bootApp({}, { DATABASE_URL: databaseUrl });
      await second.close();
    } finally {
      env.restore();
    }
  };

  await expect(refuseBoot()).rejects.toThrow(/OTP_PROVIDER/);
  await http().post('/auth/otp/verify').send({ phone: other.phone, code: 'bad' }).expect(HttpStatus.BAD_REQUEST);
  await using gate = await lockTable(db(), 'drivers');
  const pending = start(local).then((r) => r);
  await gate.arrived(1);
  await expect(refuseBoot('production')).rejects.toThrow(/OTP_PROVIDER/);
  await gate.release();
  expect((await pending).status).toBe(HttpStatus.CREATED);
  expect(await rows(local)).toHaveLength(1);
  expect(await rows(other)).toEqual([]);
  expect(await verification(other)).toBe('pending');
});

it('approves the driver on start, lets them go online, and tells their socket to re-read the profile', async () => {
  const d = await driver();
  const s = await listen(d);
  const res = await start(d);
  expect(res.status).toBe(HttpStatus.CREATED);
  expect(driverVerificationAttemptSchema.parse(res.body)).toMatchObject({ provider: 'dev', status: 'approved', livenessPrompt: null });
  expect(await rows(d)).toEqual([{ status: 'approved', decided: true, decided_by: null }]);
  expect((await http().get('/drivers/me').set(d.auth).expect(HttpStatus.OK)).body).toMatchObject({ verification: 'verified' });
  await http().put('/drivers/me/availability').set(d.auth).send({ online: true }).expect(HttpStatus.OK);
  // Asserts delivery only: within 500 ms usually means the kick, but the 1 s poll lands inside it half the time
  expect(await s.take(1, 500)).toEqual([{}]);
});

it('answers 409 to a second start once approved', async () => {
  const d = await driver();
  expect((await start(d)).status).toBe(HttpStatus.CREATED);
  const res = await start(d);
  expect(res.status).toBe(HttpStatus.CONFLICT);
  expect(res.body).toEqual({ statusCode: HttpStatus.CONFLICT, code: 'VERIFICATION_NOT_OPEN', message: expect.any(String) as string, verification: 'verified' });
  expect(await rows(d)).toHaveLength(1);
});

it('replays the approval for a retried Idempotency-Key: one attempt, one announcement', async () => {
  const d = await driver();
  const s = await listen(d);
  const key = randomUUID();
  const retry = () => http().post(ROUTE).set(d.auth).set('Idempotency-Key', key).send({});
  const first = await retry();
  expect(first.status).toBe(HttpStatus.CREATED);
  expect(first.body).toMatchObject({ provider: 'dev', status: 'approved' });
  const again = await retry();
  expect([again.status, again.body]).toEqual([HttpStatus.CREATED, first.body]);
  expect(await rows(d)).toEqual([{ status: 'approved', decided: true, decided_by: null }]);
  await sentinel(d);
  expect(await s.take(2, 2000)).toEqual([{}, { sentinel: true }]);
});

it('never approves a suspended driver: 409, no attempt, no event', async () => {
  const d = await driver();
  await db().query(`UPDATE drivers SET verification = 'suspended' WHERE user_id = $1`, [d.id]);
  const s = await listen(d);
  const res = await start(d);
  expect(res.status).toBe(HttpStatus.CONFLICT);
  expect(res.body).toMatchObject({ code: 'VERIFICATION_NOT_OPEN', verification: 'suspended' });
  expect(await rows(d)).toEqual([]);
  expect(await verification(d)).toBe('suspended');
  await sentinel(d);
  expect(await s.take(1, 2000)).toEqual([{ sentinel: true }]);
});

it('approves nothing when the announcement cannot be written: attempt, approval and event are one transaction', async () => {
  const d = await driver();
  await db().query(`CREATE FUNCTION fail_driver_updated() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'outbox down'; END $$`);
  await db().query(
    `CREATE TRIGGER fail_driver_updated BEFORE INSERT ON outbox_events FOR EACH ROW
     WHEN (NEW.topic = '${DRIVER_UPDATED_EVENT}') EXECUTE FUNCTION fail_driver_updated()`,
  );
  try {
    expect((await start(d)).status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
  } finally {
    await db().query('DROP TRIGGER fail_driver_updated ON outbox_events; DROP FUNCTION fail_driver_updated()');
  }
  expect(await verification(d)).toBe('pending');
  expect(await rows(d)).toEqual([]);
});

it('leaves no announcement when the transaction fails at commit, after the outbox row was written', async () => {
  const d = await driver();
  const s = await listen(d);
  await db().query(`CREATE FUNCTION fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit refused'; END $$`);
  // Deferred: runs at COMMIT, after approve() wrote the drivers update and the outbox row
  await db().query(
    `CREATE CONSTRAINT TRIGGER fail_at_commit AFTER INSERT ON driver_verifications DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW WHEN (NEW.driver_id = '${d.id}') EXECUTE FUNCTION fail_at_commit()`,
  );
  try {
    expect((await start(d)).status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
  } finally {
    await db().query('DROP TRIGGER fail_at_commit ON driver_verifications; DROP FUNCTION fail_at_commit()');
  }
  expect(await verification(d)).toBe('pending');
  expect(await rows(d)).toEqual([]);
  expect(
    await db().query(`SELECT 1 FROM outbox_events WHERE topic = $1 AND $2::uuid = ANY(recipients) AND payload <> '{"sentinel":true}'`, [
      DRIVER_UPDATED_EVENT,
      d.id,
    ]),
  ).toEqual([]);
  // The dispatcher may already have sent and deleted a leaked row: the ordered stream shows it either way
  await sentinel(d);
  expect(await s.take(1, 2000)).toEqual([{ sentinel: true }]);
});

// Distinct keys, so idempotency can't merge them: the drivers row lock must. Gate: an exclusive lock on drivers holds
// every request at its FOR UPDATE until all N arrived. N + gate + monitor fit the pool of 10.
describe('race', () => {
  const N = 8;
  beforeAll(() => Promise.all(Array.from({ length: N + 2 }, () => db().query('SELECT 1'))));

  it(`approves once and announces once for ${N} parallel starts`, async () => {
    for (let round = 0; round < 5; round++) {
      const d = await driver();
      const s = await listen(d);
      await using gate = await lockTable(db(), 'drivers');
      const racing = Array.from({ length: N }, () => start(d).then((r) => r));
      await gate.arrived(N);
      await gate.release();
      const [winner, ...losers] = (await Promise.all(racing)).sort((x, y) => x.status - y.status);

      expect([winner, ...losers].map((r) => r.status)).toEqual([HttpStatus.CREATED, ...Array<number>(N - 1).fill(HttpStatus.CONFLICT)]);
      expect(winner.body).toMatchObject({ status: 'approved' });
      for (const r of losers) expect(r.body).toMatchObject({ code: 'VERIFICATION_NOT_OPEN', verification: 'verified' });
      expect(await rows(d)).toEqual([{ status: 'approved', decided: true, decided_by: null }]);
      await sentinel(d);
      expect(await s.take(2, 2000)).toEqual([{}, { sentinel: true }]);
    }
  });
});
