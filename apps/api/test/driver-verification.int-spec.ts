import { driverVerificationAttemptSchema, type TokenPair } from '@lern/contracts';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { type Actor, bootApp, signIn } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';

type Attempt = { id: string; provider: string; status: string; livenessPrompt: unknown; expiresAt: string; decisionReason: string | null; createdAt: string };

let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const ROUTE = '/drivers/me/verification';
const start = (a: Actor, key: string = randomUUID(), body: object = {}) =>
  http().post(ROUTE).set(a.auth).set('Idempotency-Key', key).send(body);
const latest = (a: Actor) => http().get(ROUTE).set(a.auth);

// A pending driver (applied, never reviewed) whose token carries the driver role
async function driver(): Promise<Actor> {
  const a = await signIn(app);
  await http().post('/drivers/me').set(a.auth).send({ vehicleType: 'moto', plate: 'PP 1A-0001' }).expect(HttpStatus.CREATED);
  const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
  return { ...a, tokens, auth: { authorization: `Bearer ${tokens.accessToken}` } };
}

const setVerification = (a: Actor, status: string) => db().query('UPDATE drivers SET verification = $2 WHERE user_id = $1', [a.id, status]);

// An attempt written straight to the table; times relative to the database clock
async function seed(a: Actor, status: string, opts: { age?: string; expiresIn?: string } = {}): Promise<string> {
  const [{ id }] = await db().query<{ id: string }[]>(
    `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, decided_at, expires_at, created_at)
     VALUES ($1, 'manual', $2::text, '{"gesture": "nod", "digits": "0429"}',
             CASE WHEN $2::text IN ('approved', 'rejected') THEN now() END, now() + $3::interval, now() - $4::interval)
     RETURNING id`,
    [a.id, status, opts.expiresIn ?? '30 minutes', opts.age ?? '0 seconds'],
  );
  return id;
}

const rows = (a: Actor) =>
  db().query<{ id: string; status: string }[]>('SELECT id, status FROM driver_verifications WHERE driver_id = $1 ORDER BY created_at', [a.id]);

beforeAll(async () => {
  // Own database: the race gate counts lock waiters across the whole database
  app = await (await bootApp({}, { DATABASE_URL: await isolatedDatabase() })).init();
});

afterAll(() => app.close());

describe('POST /drivers/me/verification', () => {
  it('opens a manual attempt with a random prompt, capturable for 30 minutes by the database clock', async () => {
    const d = await driver();
    const res = await start(d);
    expect(res.status).toBe(HttpStatus.CREATED);
    const body = driverVerificationAttemptSchema.parse(res.body);
    expect(body).toEqual({
      id: expect.any(String) as string,
      provider: 'manual',
      status: 'pending_capture',
      livenessPrompt: { gesture: expect.any(String) as string, digits: expect.stringMatching(/^[0-9]{4}$/) as string },
      expiresAt: expect.any(String) as string,
      decisionReason: null,
      createdAt: expect.any(String) as string,
    });
    expect(Object.keys(res.body as object).sort()).toEqual(Object.keys(body).sort());
    expect(
      await db().query(
        `SELECT driver_id, provider, status, liveness_prompt, expires_at - created_at = interval '30 minutes' AS window
         FROM driver_verifications WHERE id = $1`,
        [body.id],
      ),
    ).toEqual([{ driver_id: d.id, provider: 'manual', status: 'pending_capture', liveness_prompt: body.livenessPrompt, window: true }]);
  });

  // Distinct keys, so idempotency can't merge them: the drivers row lock (and the one-open index behind it) must.
  // Gate: an exclusive lock on drivers holds every request at its FOR UPDATE until all N arrived. N + gate + monitor
  // fit the pool of 10.
  describe('race', () => {
    const N = 8;
    beforeAll(() => Promise.all(Array.from({ length: N + 2 }, () => db().query('SELECT 1'))));

    it(`opens exactly one attempt for ${N} parallel starts`, async () => {
      for (let round = 0; round < 5; round++) {
        const d = await driver();
        await using gate = await lockTable(db(), 'drivers');
        const racing = Array.from({ length: N }, () => start(d).then((r) => r));
        await gate.arrived(N);
        await gate.release();
        const [winner, ...losers] = (await Promise.all(racing)).sort((x, y) => x.status - y.status);

        expect([winner, ...losers].map((r) => r.status)).toEqual([HttpStatus.CREATED, ...Array<number>(N - 1).fill(HttpStatus.CONFLICT)]);
        const won = winner.body as Attempt;
        for (const r of losers) {
          expect(r.body).toEqual({ statusCode: HttpStatus.CONFLICT, code: 'VERIFICATION_IN_PROGRESS', message: expect.any(String) as string, attempt: won });
        }
        expect(await rows(d)).toEqual([{ id: won.id, status: 'pending_capture' }]);
      }
    });
  });

  describe('attempt cap: 5 per rolling 24 hours, every status counts', () => {
    it('refuses a sixth attempt within 24 hours and writes nothing', async () => {
      const d = await driver();
      for (const status of ['expired', 'rejected', 'expired', 'rejected', 'expired']) await seed(d, status, { age: '1 hour' });
      const res = await start(d);
      expect(res.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(res.body).toEqual({
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: 'VERIFICATION_ATTEMPT_LIMIT',
        message: expect.any(String) as string,
        retryAt: expect.any(String) as string,
      });
      expect(await rows(d)).toHaveLength(5);
    });

    it('stops counting an attempt once it is 24 hours old', async () => {
      const d = await driver();
      await seed(d, 'rejected', { age: '25 hours' });
      for (const status of ['expired', 'rejected', 'expired', 'rejected']) await seed(d, status, { age: '1 hour' });
      expect((await start(d)).status).toBe(HttpStatus.CREATED);
      expect((await start(d)).status).toBe(HttpStatus.CONFLICT); // now open, so the cap is not what answers
      await db().query(`UPDATE driver_verifications SET status = 'expired' WHERE driver_id = $1 AND status = 'pending_capture'`, [d.id]);
      expect((await start(d)).status).toBe(HttpStatus.TOO_MANY_REQUESTS);
    });

    it('counts an attempt just inside the window', async () => {
      const d = await driver();
      await seed(d, 'rejected', { age: '23 hours 59 minutes' });
      for (const status of ['expired', 'rejected', 'expired', 'rejected']) await seed(d, status, { age: '1 hour' });
      expect((await start(d)).status).toBe(HttpStatus.TOO_MANY_REQUESTS);
    });
  });

  describe('one open attempt', () => {
    it('expires a capture past its window and opens a new attempt', async () => {
      const d = await driver();
      const old = await seed(d, 'pending_capture', { age: '31 minutes', expiresIn: '-1 second' });
      const res = await start(d);
      expect(res.status).toBe(HttpStatus.CREATED);
      expect(await rows(d)).toEqual([
        { id: old, status: 'expired' },
        { id: (res.body as Attempt).id, status: 'pending_capture' },
      ]);
    });

    it('answers 409 with the open capture while it is still capturable', async () => {
      const d = await driver();
      const open = await seed(d, 'pending_capture', { expiresIn: '10 minutes' });
      const res = await start(d);
      expect(res.status).toBe(HttpStatus.CONFLICT);
      expect(res.body).toEqual({
        statusCode: HttpStatus.CONFLICT,
        code: 'VERIFICATION_IN_PROGRESS',
        message: expect.any(String) as string,
        attempt: { ...((await latest(d)).body as Attempt), id: open, status: 'pending_capture' },
      });
      expect(await rows(d)).toEqual([{ id: open, status: 'pending_capture' }]);
    });

    it('never expires a submitted attempt, even past its capture window', async () => {
      const d = await driver();
      const submitted = await seed(d, 'submitted', { age: '2 hours', expiresIn: '-90 minutes' });
      const res = await start(d);
      expect(res.status).toBe(HttpStatus.CONFLICT);
      expect(res.body).toMatchObject({ code: 'VERIFICATION_IN_PROGRESS', attempt: { id: submitted, status: 'submitted' } });
      expect(await rows(d)).toEqual([{ id: submitted, status: 'submitted' }]);
    });
  });

  describe('who may start', () => {
    it.each(['verified', 'suspended', 'banned'])('answers 409 to a %s driver and writes nothing', async (verification) => {
      const d = await driver();
      await setVerification(d, verification);
      const res = await start(d);
      expect(res.status).toBe(HttpStatus.CONFLICT);
      expect(res.body).toEqual({ statusCode: HttpStatus.CONFLICT, code: 'VERIFICATION_NOT_OPEN', message: expect.any(String) as string, verification });
      expect(await rows(d)).toEqual([]);
    });

    it('is 403 for a rider, 404 for a driver role without a profile, and 401 without a token', async () => {
      const rider = await signIn(app);
      expect((await start(rider)).status).toBe(HttpStatus.FORBIDDEN);
      const d = await driver();
      await db().query('DELETE FROM drivers WHERE user_id = $1', [d.id]);
      expect((await start(d)).status).toBe(HttpStatus.NOT_FOUND);
      expect((await http().post(ROUTE).send({})).status).toBe(HttpStatus.UNAUTHORIZED);
    });
  });

  it('replays the first answer for a retried Idempotency-Key', async () => {
    const d = await driver();
    const key = randomUUID();
    const first = await start(d, key);
    expect(first.status).toBe(HttpStatus.CREATED);
    const again = await start(d, key);
    expect([again.status, again.body]).toEqual([HttpStatus.CREATED, first.body]);
    expect(await rows(d)).toHaveLength(1);
  });

  it('needs no body', async () => {
    const d = await driver();
    expect((await http().post(ROUTE).set(d.auth).set('Idempotency-Key', randomUUID())).status).toBe(HttpStatus.CREATED);
  });

  it('ignores smuggled fields: the driver comes from the token and the server picks the provider', async () => {
    const [a, b] = [await driver(), await driver()];
    const res = await start(b, randomUUID(), { driverId: a.id, provider: 'dev', status: 'approved' });
    expect(res.status).toBe(HttpStatus.CREATED);
    expect(res.body).toMatchObject({ provider: 'manual', status: 'pending_capture' });
    expect(await rows(a)).toEqual([]);
    expect(await rows(b)).toEqual([{ id: (res.body as Attempt).id, status: 'pending_capture' }]);
  });
});

describe('GET /drivers/me/verification', () => {
  it("returns the caller's latest attempt", async () => {
    const d = await driver();
    await seed(d, 'rejected', { age: '2 hours' });
    const created = (await start(d).expect(HttpStatus.CREATED)).body as Attempt;
    const res = await latest(d);
    expect(res.status).toBe(HttpStatus.OK);
    expect(res.body).toEqual(created);
  });

  it('reads a capture past its window as expired without writing', async () => {
    const d = await driver();
    const id = await seed(d, 'pending_capture', { age: '31 minutes', expiresIn: '-1 second' });
    expect((await latest(d)).body).toMatchObject({ id, status: 'expired' });
    expect(await rows(d)).toEqual([{ id, status: 'pending_capture' }]);
  });

  it('never shows who decided, the decision details or the scanned licence', async () => {
    const d = await driver();
    const id = await seed(d, 'rejected');
    const [{ id: staffId }] = await db().query<{ id: string }[]>(
      `INSERT INTO staff_users (email, display_name) VALUES ($1, 'Reviewer') RETURNING id`,
      [`kyc-${randomUUID()}@lern.example`],
    );
    await db().query(
      `UPDATE driver_verifications SET decided_by = $2, decision_reason = 'Face does not match', decision_summary = '{"score": 0.2}',
              licence_qr_text = 'LICENCE-123' WHERE id = $1`,
      [id, staffId],
    );
    const res = await latest(d);
    expect(res.body).toEqual({
      id,
      provider: 'manual',
      status: 'rejected',
      livenessPrompt: { gesture: 'nod', digits: '0429' },
      expiresAt: expect.stringMatching(/Z$/) as string,
      decisionReason: null, // a staff note, never the driver's
      createdAt: expect.stringMatching(/Z$/) as string,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/Face does not match|LICENCE-123|score|Reviewer|decidedBy|decisionSummary|licenceQrText/);
    expect(JSON.stringify(res.body)).not.toContain(staffId);
  });

  // IDOR: the route has no id, so the only way to reach A's attempt would be a query that ignores the caller
  it("never shows one driver another driver's attempt", async () => {
    const [a, b] = [await driver(), await driver()];
    const mine = ((await start(a).expect(HttpStatus.CREATED)).body as Attempt).id;
    expect((await latest(b)).status).toBe(HttpStatus.NOT_FOUND);
    const theirs = ((await start(b).expect(HttpStatus.CREATED)).body as Attempt).id;
    expect((await latest(b)).body).toMatchObject({ id: theirs });
    expect((await latest(a)).body).toMatchObject({ id: mine });
  });

  it('is 404 with no attempt, 403 for a rider and 401 without a token', async () => {
    expect((await latest(await driver())).status).toBe(HttpStatus.NOT_FOUND);
    expect((await latest(await signIn(app))).status).toBe(HttpStatus.FORBIDDEN);
    expect((await http().get(ROUTE)).status).toBe(HttpStatus.UNAUTHORIZED);
  });
});
