import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { DRIVER_UPDATED_EVENT, type DriverProfile, driverProfileSchema, type TokenPair } from '@lern/contracts';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { OutboxService } from '../src/outbox/outbox.service';
import { type Actor, bootApp, signIn } from './support/actors';
import { holdLock, lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// What a refused, expired, capped, suspended or banned driver reads about why and what next (M7.A5c)
let app: INestApplication<App>;
let url: string;
let reviewer: Staff;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const { send, staffWithPerms } = staffHelpers(() => app);
const ROUTE = '/drivers/me/verification';
const PLATE = { vehicleType: 'moto', plate: 'PP 1A-0001' };

const start = (a: Actor, key: string = randomUUID(), body: object = {}) =>
  http().post(ROUTE).set(a.auth).set('Idempotency-Key', key).send(body);
const me = (a: Actor) => http().get('/drivers/me').set(a.auth);
const latest = (a: Actor) => http().get(ROUTE).set(a.auth);
const guidance = async (a: Actor) => driverProfileSchema.parse((await me(a).expect(HttpStatus.OK)).body as DriverProfile).guidance;
const refuse = (id: string, body: object, key: string = randomUUID(), s: Staff = reviewer) =>
  send(s, 'post', `/admin/driver-verifications/${id}/refuse`, body, key);
const move = async (step: 'suspend' | 'unsuspend' | 'ban', a: Actor, reason: string) =>
  send(await staffWithPerms(`drivers.${step}`), 'post', `/admin/drivers/${a.id}/${step}`, { reason }, randomUUID());
const say = (reason: string | null, nextStep: string, retryAt: unknown = null) => ({ reason, nextStep, retryAt });

async function driver(): Promise<Actor> {
  const a = await signIn(app);
  await http().post('/drivers/me').set(a.auth).send(PLATE).expect(HttpStatus.CREATED);
  const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
  return { ...a, tokens, auth: { authorization: `Bearer ${tokens.accessToken}` } };
}
const setVerification = (a: Actor, to: string) => sql('UPDATE drivers SET verification = $2 WHERE user_id = $1', [a.id, to]);

// An attempt written straight to the table; times relative to the database clock
async function seed(a: Actor, status: string, opts: { age?: string; expiresIn?: string; refusal?: string } = {}): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>(
    `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, decided_at, expires_at, created_at)
     VALUES ($1, 'manual', $2::text, '{"gesture": "nod", "digits": "0429"}',
             CASE WHEN $2::text IN ('approved', 'rejected') THEN now() END, now() + $3::interval, now() - $4::interval)
     RETURNING id`,
    [a.id, status, opts.expiresIn ?? '30 minutes', opts.age ?? '0 seconds'],
  );
  if (opts.refusal) await sql('UPDATE driver_verifications SET refusal_reason = $2 WHERE id = $1', [id, opts.refusal]);
  return id;
}
const stored = async (id: string) =>
  (
    await sql<{ status: string; note: string | null; code: string | null }[]>(
      'SELECT status, decision_reason AS note, refusal_reason AS code FROM driver_verifications WHERE id = $1',
      [id],
    )
  )[0];
const audit = (target: string) =>
  sql<{ action: string; reason: string | null; after: object }[]>(
    'SELECT action, reason, after FROM admin_audit_log WHERE target_id = $1 ORDER BY id',
    [target],
  );
// Every outbox row written for the driver, kept by a trigger: the publisher deletes the row itself
const announced = (a: Actor) => sql<{ topic: string; payload: object }[]>('SELECT topic, payload FROM outbox_log WHERE $1 = ANY(recipients)', [a.id]);

// A connected socket recording every event; after a sentinel row, take(n) returns everything the test caused
const sockets: Socket[] = [];
async function listen(a: Actor) {
  const socket = io(url, { auth: { token: a.tokens.accessToken }, transports: ['websocket'], reconnection: false });
  sockets.push(socket);
  const events: [string, unknown][] = [];
  socket.onAny((event: string, payload: unknown) => events.push([event, payload]));
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('connect_error', reject));
  const take = async (n: number) => {
    await sql(`INSERT INTO outbox_events (topic, recipients, payload) VALUES ($1, ARRAY[$2]::uuid[], '{"sentinel":true}')`, [DRIVER_UPDATED_EVENT, a.id]);
    app.get(OutboxService).kick();
    for (const end = Date.now() + 2000; events.length < n; ) {
      if (Date.now() > end) throw new Error(`${events.length} of ${n} events`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return events;
  };
  return { socket, take };
}
const NUDGE = [DRIVER_UPDATED_EVENT, {}];
const SENTINEL = [DRIVER_UPDATED_EVENT, { sentinel: true }];

beforeAll(async () => {
  // Own database: the race gates count lock waiters database-wide
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  url = await app.getUrl();
  await sql('CREATE TABLE outbox_log (topic text, recipients uuid[], payload jsonb)');
  await sql(`CREATE FUNCTION log_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO outbox_log VALUES (NEW.topic, NEW.recipients, NEW.payload); RETURN NEW; END $$`);
  await sql('CREATE TRIGGER outbox_log AFTER INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION log_outbox()');
  reviewer = await staffWithPerms('drivers.verify');
});
afterEach(() => sockets.splice(0).forEach((s) => s.disconnect()));
afterAll(() => app.close());

describe('staff notes', () => {
  const MARKER = `staff-only-${randomUUID()}`;
  const reads = async (a: Actor) => [(await me(a)).body, (await latest(a)).body] as unknown[];

  it('reach staff and nobody else: no read, replay, socket event or outbox payload of any driver', async () => {
    const [d, other] = [await driver(), await driver()];
    const [mine, theirs] = [await listen(d), await listen(other)];
    const firstKey = randomUUID();
    const id = ((await start(d, firstKey).expect(HttpStatus.CREATED)).body as { id: string }).id;
    await sql(`UPDATE driver_verifications SET status = 'submitted' WHERE id = $1`, [id]);

    const res = await refuse(id, { reason: `refuse ${MARKER}`, refusalReason: 'document_expired' });
    expect(res.status).toBe(HttpStatus.OK);
    expect(res.body).toMatchObject({ decisionReason: `refuse ${MARKER}`, refusalReason: 'document_expired' });
    expect((await send(reviewer, 'post', `/admin/driver-verifications/${id}/approve`, {}, randomUUID())).status).toBe(HttpStatus.CONFLICT);
    expect(await audit(id)).toEqual([
      {
        action: 'driver_verification.refuse',
        reason: `refuse ${MARKER}`,
        after: { status: 'rejected', driverVerification: 'pending', refusalReason: 'document_expired' },
      },
    ]);

    const seen: unknown[] = [...(await reads(d)), ...(await reads(other))];
    expect((seen[0] as DriverProfile).guidance).toEqual(say('document_expired', 'start_check'));
    expect(seen[1]).toMatchObject({ id, status: 'rejected', decisionReason: null });
    const nextKey = randomUUID();
    seen.push((await start(d, firstKey)).body, (await start(d, nextKey)).body, (await start(d, nextKey)).body);

    const [verified, banned] = [await driver(), await driver()];
    const watching = await listen(verified);
    await setVerification(verified, 'verified');
    expect((await move('suspend', verified, `suspend ${MARKER}`)).status).toBe(HttpStatus.OK);
    seen.push(...(await reads(verified)), (await start(verified)).body);
    expect((await move('ban', banned, `ban ${MARKER}`)).status).toBe(HttpStatus.OK);
    seen.push(...(await reads(banned)), (await start(banned)).body);

    seen.push(await mine.take(2), await theirs.take(1), await watching.take(2));
    for (const who of [d, other, verified, banned]) seen.push(await announced(who));
    expect(JSON.stringify(seen)).not.toContain(MARKER);
    // Still where staff read it
    expect((await audit(verified.id))[0].reason).toBe(`suspend ${MARKER}`);
    expect((await audit(banned.id))[0].reason).toBe(`ban ${MARKER}`);
  });

  it('are not shown for a refusal decided before notes were private', async () => {
    const d = await driver();
    const id = await seed(d, 'rejected');
    await sql(`UPDATE driver_verifications SET decision_reason = 'old staff text' WHERE id = $1`, [id]);
    expect((await latest(d)).body).toMatchObject({ id, decisionReason: null });
    expect(await guidance(d)).toEqual(say('other', 'start_check'));
  });
});

describe('guidance on GET /drivers/me', () => {
  it('says to start a check on applying, in the apply answer too, whatever the client sends', async () => {
    const a = await signIn(app);
    const res = await http()
      .post('/drivers/me')
      .set(a.auth)
      .send({ ...PLATE, guidance: say('account_banned', 'none'), retryAt: '2030-01-01T00:00:00.000Z' });
    expect(res.status).toBe(HttpStatus.CREATED);
    expect(res.body).toEqual({ ...PLATE, verification: 'pending', availability: 'offline', guidance: say(null, 'start_check') });
    const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
    const read = await http().get('/drivers/me?nextStep=none&reason=other').set('authorization', `Bearer ${tokens.accessToken}`);
    expect(read.body).toEqual(res.body);
  });

  it('follows the latest attempt', async () => {
    const d = await driver();
    await seed(d, 'rejected', { age: '50 hours', refusal: 'national_id_unclear' });
    await seed(d, 'rejected', { age: '49 hours', refusal: 'selfie_prompt_missed' });
    expect(await guidance(d)).toEqual(say('selfie_prompt_missed', 'start_check'));

    const open = await seed(d, 'pending_capture', { age: '48 hours' });
    expect(await guidance(d)).toEqual(say(null, 'capture'));
    await sql(`UPDATE driver_verifications SET expires_at = now() - interval '1 second' WHERE id = $1`, [open]);
    expect(await guidance(d)).toEqual(say('capture_expired', 'start_check'));
    await sql(`UPDATE driver_verifications SET status = 'expired' WHERE id = $1`, [open]);
    expect(await guidance(d)).toEqual(say('capture_expired', 'start_check'));

    await seed(d, 'submitted', { age: '1 hour' });
    expect(await guidance(d)).toEqual(say(null, 'wait_for_review'));
  });

  it('sends a suspended driver to support, and tells a banned one there is nothing to do', async () => {
    const d = await driver();
    await setVerification(d, 'verified');
    expect(await guidance(d)).toEqual(say(null, 'none'));
    expect((await move('suspend', d, 'n')).status).toBe(HttpStatus.OK);
    expect(await guidance(d)).toEqual(say('account_suspended', 'contact_support'));
    expect((await move('unsuspend', d, 'n')).status).toBe(HttpStatus.OK);
    expect(await guidance(d)).toEqual(say(null, 'none'));
    expect((await move('ban', d, 'n')).status).toBe(HttpStatus.OK);
    expect(await guidance(d)).toEqual(say('account_banned', 'none'));
    expect((await start(d)).status).toBe(HttpStatus.CONFLICT);

    const refused = await driver();
    await seed(refused, 'rejected', { refusal: 'selfie_unclear' });
    expect((await move('ban', refused, 'n')).status).toBe(HttpStatus.OK);
    expect(await guidance(refused)).toEqual(say('account_banned', 'none'));
    expect((await start(refused)).status).toBe(HttpStatus.CONFLICT);
  });

  it("never changes with another driver's attempts", async () => {
    const [a, b, fresh] = [await driver(), await driver(), await driver()];
    await seed(b, 'submitted', { age: '1 hour' });
    for (let i = 0; i < 4; i++) await seed(a, 'expired', { age: '2 hours' });
    const id = await seed(a, 'submitted');
    expect((await refuse(id, { reason: 'n', refusalReason: 'selfie_unclear' })).status).toBe(HttpStatus.OK);
    expect(await guidance(a)).toEqual(say('selfie_unclear', 'retry_later', expect.any(String)));
    expect(await guidance(b)).toEqual(say(null, 'wait_for_review'));
    expect(await guidance(fresh)).toEqual(say(null, 'start_check'));
    expect((await start(fresh)).status).toBe(HttpStatus.CREATED);
  });

  describe('at the attempt cap', () => {
    // The retry time is the 5th latest attempt's creation plus 24 h, rounded up 1 ms
    const isDue = async (retryAt: string, id: string) =>
      (
        await sql<{ ok: boolean }[]>(
          `SELECT $2::timestamptz > created_at + interval '24 hours' AND $2::timestamptz <= created_at + interval '24 hours 1 millisecond' AS ok
           FROM driver_verifications WHERE id = $1`,
          [id, retryAt],
        )
      )[0].ok;
    const age = (id: string, interval: string) =>
      sql(`UPDATE driver_verifications SET created_at = now() - $2::interval WHERE id = $1`, [id, interval]);

    it('says when to retry, the same time as the 429, until it has passed', async () => {
      const d = await driver();
      const sixth = await seed(d, 'expired', { age: '23 hours' });
      const fifth = await seed(d, 'expired', { age: '20 hours' });
      for (let i = 0; i < 3; i++) await seed(d, 'expired', { age: '2 hours' });
      await seed(d, 'rejected', { age: '1 hour', refusal: 'driving_licence_unclear' });

      const capped = (await guidance(d))!;
      expect(capped).toEqual(say('driving_licence_unclear', 'retry_later', expect.any(String)));
      expect(await isDue(capped.retryAt!, fifth)).toBe(true);
      const res = await start(d, randomUUID(), { retryAt: '2000-01-01T00:00:00.000Z' });
      expect(res.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(res.body).toEqual({
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: 'VERIFICATION_ATTEMPT_LIMIT',
        message: expect.any(String) as string,
        retryAt: capped.retryAt,
      });

      // The sixth leaves the window: the fifth still holds the cap alone
      await age(sixth, '25 hours');
      expect(await guidance(d)).toEqual(capped);
      await age(fifth, '23 hours 59 minutes');
      expect(await guidance(d)).toMatchObject({ nextStep: 'retry_later' });
      expect((await start(d)).status).toBe(HttpStatus.TOO_MANY_REQUESTS);
      await age(fifth, '24 hours');
      expect(await guidance(d)).toEqual(say('driving_licence_unclear', 'start_check'));
      expect((await start(d)).status).toBe(HttpStatus.CREATED);
    });

    it('keeps an open attempt ahead of the cap, and says an expired one can be retried later', async () => {
      const d = await driver();
      for (let i = 0; i < 4; i++) await seed(d, 'expired', { age: '2 hours' });
      const open = await seed(d, 'pending_capture');
      expect(await guidance(d)).toEqual(say(null, 'capture'));
      await sql(`UPDATE driver_verifications SET status = 'submitted' WHERE id = $1`, [open]);
      expect(await guidance(d)).toEqual(say(null, 'wait_for_review'));
      await sql(`UPDATE driver_verifications SET status = 'expired' WHERE id = $1`, [open]);
      expect(await guidance(d)).toEqual(say('capture_expired', 'retry_later', expect.any(String)));
    });
  });
});

describe('a refusal', () => {
  const submitted = async () => {
    const d = await driver();
    return { d, id: await seed(d, 'submitted') };
  };

  it('nudges a connected driver once, and the re-read gives the reason', async () => {
    const { d, id } = await submitted();
    const { take } = await listen(d);
    expect((await refuse(id, { reason: 'n', refusalReason: 'national_id_unclear' })).status).toBe(HttpStatus.OK);
    expect(await take(2)).toEqual([NUDGE, SENTINEL]);
    expect(await guidance(d)).toEqual(say('national_id_unclear', 'start_check'));
  });

  it('reaches a driver who was offline when it happened, on the re-read after reconnecting', async () => {
    const { d, id } = await submitted();
    (await listen(d)).socket.disconnect();
    expect(await guidance(d)).toEqual(say(null, 'wait_for_review'));
    expect((await refuse(id, { reason: 'n', refusalReason: 'document_not_accepted' })).status).toBe(HttpStatus.OK);
    await listen(d);
    expect(await guidance(d)).toEqual(say('document_not_accepted', 'start_check'));
  });

  it('without a code, from an older admin tab, reads as other', async () => {
    const { d, id } = await submitted();
    expect((await refuse(id, { reason: 'n' })).status).toBe(HttpStatus.OK);
    expect(await stored(id)).toEqual({ status: 'rejected', note: 'n', code: 'other' });
    expect(await guidance(d)).toEqual(say('other', 'start_check'));
  });

  it('replayed with the same key: same answer, one decision, one audit row, one event', async () => {
    const { d, id } = await submitted();
    const key = randomUUID();
    const body = { reason: 'n', refusalReason: 'selfie_unclear' };
    const first = await refuse(id, body, key);
    const again = await refuse(id, body, key);
    expect([first.status, again.status, again.body]).toEqual([HttpStatus.OK, HttpStatus.OK, first.body]);
    expect(await audit(id)).toHaveLength(1);
    expect(await announced(d)).toEqual([{ topic: DRIVER_UPDATED_EVENT, payload: {} }]);
  });

  it.each(['face_mismatch', 'capture_expired', '', null])('with the code %j is 400 and writes nothing', async (refusalReason) => {
    const { d, id } = await submitted();
    expect((await refuse(id, { reason: 'n', refusalReason })).status).toBe(HttpStatus.BAD_REQUEST);
    expect(await stored(id)).toEqual({ status: 'submitted', note: null, code: null });
    expect(await audit(id)).toEqual([]);
    expect(await announced(d)).toEqual([]);
  });

  it.each(['audit line', 'event'])('rolls back status, code, note and event together when the %s cannot be written', async (what) => {
    const { d, id } = await submitted();
    if (what === 'audit line') {
      jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('audit unavailable'));
    } else {
      await sql(`CREATE FUNCTION fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'outbox down'; END $$`);
      await sql('CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION fail_outbox()');
    }
    try {
      expect((await refuse(id, { reason: 'n', refusalReason: 'selfie_unclear' })).status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    } finally {
      await sql('DROP TRIGGER IF EXISTS fail_outbox ON outbox_events; DROP FUNCTION IF EXISTS fail_outbox()');
    }
    expect(await stored(id)).toEqual({ status: 'submitted', note: null, code: null });
    expect(await audit(id)).toEqual([]);
    expect(await announced(d)).toEqual([]);
    expect(await guidance(d)).toEqual(say(null, 'wait_for_review'));
  });
});

// The gate holds a lock; arrived(n) proves n requests wait on it. N + gate + monitor fit the pool of 10.
describe('race', () => {
  beforeAll(() => Promise.all(Array.from({ length: 4 }, () => sql('SELECT 1'))));

  it.each([['refuse', 'ban'], ['ban', 'refuse']] as const)('%s then %s, both waiting on the driver: banned', async (first, second) => {
    const d = await driver();
    const id = await seed(d, 'submitted');
    const banner = await staffWithPerms('drivers.ban');
    const requests = {
      refuse: () => refuse(id, { reason: 'n', refusalReason: 'selfie_unclear' }),
      ban: () => send(banner, 'post', `/admin/drivers/${d.id}/ban`, { reason: 'n' }, randomUUID()),
    };
    await using gate = await holdLock(db(), 'SELECT 1 FROM drivers WHERE user_id = $1 FOR UPDATE', [d.id]);
    const one = requests[first]().then((r) => r);
    await gate.arrived(1);
    const two = requests[second]().then((r) => r);
    await gate.arrived(2);
    await gate.release();
    expect((await Promise.all([one, two])).map((r) => r.status)).toEqual([HttpStatus.OK, HttpStatus.OK]);
    expect(await stored(id)).toMatchObject({ status: 'rejected', code: 'selfie_unclear' });
    expect(await guidance(d)).toEqual(say('account_banned', 'none'));
    expect((await start(d)).status).toBe(HttpStatus.CONFLICT);
  });

  it('reads the profile without waiting while a refusal is uncommitted, and the reason once it commits', async () => {
    const d = await driver();
    const id = await seed(d, 'submitted');
    // Held at its last write, the audit line: the attempt is already updated, not yet committed
    await using gate = await lockTable(db(), 'admin_audit_log', 'EXCLUSIVE');
    const refusing = refuse(id, { reason: 'n', refusalReason: 'selfie_unclear' }).then((r) => r);
    await gate.arrived(1);
    expect(await guidance(d)).toEqual(say(null, 'wait_for_review'));
    await gate.release();
    expect((await refusing).status).toBe(HttpStatus.OK);
    expect(await guidance(d)).toEqual(say('selfie_unclear', 'start_check'));
  });
});
