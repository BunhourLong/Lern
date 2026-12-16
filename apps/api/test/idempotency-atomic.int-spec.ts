import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { bootApp } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';
import type { Quote, Ride, TokenPair } from '@lern/contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { DriversService } from '../src/drivers/drivers.service';
import request from 'supertest';
import { OutboxService } from '../src/outbox/outbox.service';
import { RouteProvider } from '../src/pricing/route.provider';
import { type Actor, signIn, uniquePhone } from './support/actors';
import { assign } from './support/offers';

let app: INestApplication<App>;
let db: DataSource;
const { customRole, send, staffWith, staffWithPerms } = staffHelpers(() => app);

beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  db = app.get(DataSource);
});
afterAll(() => app.close());

async function fixture() {
  const actor = await staffWithPerms('roles.manage');
  const id = await customRole([]);
  const path = `/admin/roles/${id}`;
  const key = randomUUID();
  const edit = (description = 'Late shift', caller: Staff = actor, requestKey: string = key) =>
    send(caller, 'patch', path, { description, reason: 'Schedule' }, requestKey);
  const state = async () => {
    const [row] = await db.query<unknown[]>(
      `SELECT description,
         (SELECT count(*)::int FROM admin_audit_log WHERE target_id = $1::uuid::text AND action = 'role.update') AS edits,
         (SELECT count(*)::int FROM idempotency_keys WHERE key = $2) AS claims,
         (SELECT count(response)::int FROM idempotency_keys WHERE key = $2) AS results
       FROM staff_roles WHERE id = $1::uuid`,
      [id, key],
    );
    return row;
  };
  return { actor, id, key, path, edit, state };
}

const unchanged = { description: '', edits: 0, claims: 0, results: 0 };
const committed = { description: 'Late shift', edits: 1, claims: 1, results: 1 };

it('rolls back the edit, audit and claim when saving the result fails, then accepts the same request once', async () => {
  const { edit, state } = await fixture();
  // A sequence survives rollback. It proves the request reached the result write, even if another error also gives 500.
  await db.query('CREATE SEQUENCE receipt_attempt');
  await db.query(`ALTER TABLE idempotency_keys ADD CONSTRAINT reject_result
    CHECK (response IS NULL OR nextval('receipt_attempt') < 0) NOT VALID`);
  try {
    await edit().expect(500);
    expect(await db.query<unknown[]>('SELECT is_called FROM receipt_attempt')).toEqual([{ is_called: true }]);
  } finally {
    await db.query('ALTER TABLE idempotency_keys DROP CONSTRAINT reject_result');
  }
  const interrupted = await state();
  const retry = await edit().expect(200);
  expect((await edit().expect(200)).body).toEqual(retry.body);
  expect({ interrupted, retried: await state() }).toEqual({ interrupted: unchanged, retried: committed });
});

it('recovers a lost HTTP reply after a later edit without reverting it or repeating either audit', async () => {
  const { actor, edit, id, state } = await fixture();
  let original: unknown;
  const reply = jest.spyOn(app.getHttpAdapter(), 'reply').mockImplementationOnce((res: ServerResponse, body: unknown) => {
    original = { status: res.statusCode, body };
    res.destroy();
  });
  try {
    await expect(edit()).rejects.toMatchObject({ code: 'ECONNRESET' });
  } finally {
    reply.mockRestore();
  }
  expect(original).toMatchObject({ status: 200, body: { id, description: 'Late shift', permissions: [] } });
  expect(await state()).toEqual(committed);
  await edit('Later', actor, randomUUID()).expect(200);
  const retry = await edit().expect(200);
  expect({ status: retry.status, body: retry.body as unknown }).toEqual(original);
  await edit('Different').expect(422);
  expect(await state()).toEqual({ ...committed, description: 'Later', edits: 2 });
});

it('leaves malformed requests reusable and checks the current caller before returning a result', async () => {
  const { actor, edit, key, path, state } = await fixture();
  await send(actor, 'patch', path, { description: 'No reason' }, key).expect(400);
  expect(await state()).toEqual(unchanged);
  const role = await customRole(['roles.manage']);
  const other = await staffWith([role]);
  await edit().expect(200);
  const second = await edit('Other shift', other).expect(200);
  expect(second.body).toMatchObject({ description: 'Other shift' });
  await db.query("UPDATE staff_role_permissions SET permission = 'staff.view' WHERE role_id = $1", [role]);
  await edit('Other shift', other).expect(403);
  expect(await state()).toEqual({ description: 'Other shift', edits: 2, claims: 2, results: 2 });
});

it('commits one edit when two identical requests reach the database together', async () => {
  const { edit, state } = await fixture();
  await using gate = await lockTable(db, 'idempotency_keys', 'SHARE');
  const first = edit().then((r) => r);
  await gate.arrived(1);
  const duplicate = edit().then((r) => r);
  await gate.arrived(2);
  await gate.release();
  const replies = await Promise.all([first, duplicate]);
  const original = replies.find((r) => r.status === 200);
  expect(original).toBeDefined();
  for (const reply of replies) {
    expect([200, 409]).toContain(reply.status);
    const completed = reply.status === 409 ? await edit().expect(200) : reply;
    expect(completed.body).toEqual(original?.body);
  }
  expect(await state()).toEqual(committed);
});

// M7.S3: every @Idempotent() route claims its key and stores its result inside its own business transaction

const http = () => request(app.getHttpServer());
const count = async (query: string, params: unknown[] = []) => (await db.query<{ n: number }[]>(query, params))[0].n;
// Lock waiters in the order they started waiting: the claim (idempotency_keys), the audit line, or anything else
const waiters = async () =>
  (
    await db.query<{ query: string }[]>(
      `SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' ORDER BY query_start`,
    )
  ).map(({ query }) => (query.includes('INSERT INTO idempotency_keys') ? 'claim' : query.includes('admin_audit_log') ? 'audit' : query));

// Rejects every stored result. The sequence survives rollback, so it proves the request reached the result write.
async function failingReceipts<T>(run: () => Promise<T>): Promise<T> {
  const seq = `receipt_${randomUUID().replaceAll('-', '')}`;
  await db.query(`CREATE SEQUENCE ${seq}`);
  await db.query(`ALTER TABLE idempotency_keys ADD CONSTRAINT reject_receipts CHECK (response IS NULL OR nextval('${seq}') < 0) NOT VALID`);
  try {
    const result = await run();
    expect(await db.query(`SELECT is_called FROM ${seq}`)).toEqual([{ is_called: true }]);
    return result;
  } finally {
    await db.query('ALTER TABLE idempotency_keys DROP CONSTRAINT reject_receipts');
  }
}

describe('overlapping requests on one role (lock gate on the audit write)', () => {
  it('makes a duplicate that waited on the first claim replay its committed result', async () => {
    const { edit, state } = await fixture();
    await using gate = await lockTable(db, 'admin_audit_log', 'EXCLUSIVE');
    const first = edit().then((r) => r);
    await gate.arrived(1);
    const duplicate = edit().then((r) => r);
    await gate.arrived(2);
    expect(await waiters()).toEqual(['audit', 'claim']);
    await gate.release();
    const [a, b] = await Promise.all([first, duplicate]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body).toEqual(a.body);
    expect(await state()).toEqual(committed);
  });

  it('lets a waiting duplicate run once when the first attempt fails to store its result', async () => {
    const { edit, state } = await fixture();
    const seq = `receipt_${randomUUID().replaceAll('-', '')}`;
    await db.query(`CREATE SEQUENCE ${seq}`);
    await db.query(`ALTER TABLE idempotency_keys ADD CONSTRAINT reject_first CHECK (response IS NULL OR nextval('${seq}') > 1) NOT VALID`);
    try {
      await using gate = await lockTable(db, 'admin_audit_log', 'EXCLUSIVE');
      const first = edit().then((r) => r);
      await gate.arrived(1);
      const duplicate = edit().then((r) => r);
      await gate.arrived(2);
      expect(await waiters()).toEqual(['audit', 'claim']);
      await gate.release();
      const replies = await Promise.all([first, duplicate]);
      expect(replies.map((r) => r.status)).toEqual([500, 200]);
      // Only the first result write fails: the replay reads the committed one
      expect((await edit().expect(200)).body).toEqual(replies[1].body);
    } finally {
      await db.query('ALTER TABLE idempotency_keys DROP CONSTRAINT reject_first');
    }
    expect(await state()).toEqual(committed);
  });

  it('commits both of two different keys editing the same role, without a deadlock', async () => {
    const { actor, edit, id } = await fixture();
    await using gate = await lockTable(db, 'admin_audit_log', 'EXCLUSIVE');
    const first = edit('Early shift', actor, randomUUID()).then((r) => r);
    await gate.arrived(1);
    const second = edit('Late shift', actor, randomUUID()).then((r) => r);
    await gate.arrived(2);
    await gate.release();
    expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([200, 200]);
    const edits = await count(`SELECT count(*)::int AS n FROM admin_audit_log WHERE target_id = $1::uuid::text AND action = 'role.update'`, [id]);
    expect({ edits, description: (await db.query<{ d: string }[]>('SELECT description AS d FROM staff_roles WHERE id = $1', [id]))[0].d }).toEqual({
      edits: 2,
      description: 'Late shift',
    });
  });
});

describe('claims that never completed', () => {
  // The request hash as every version of the interceptor derives it, so a row stored before M7.S3 matches its retry
  const requestHash = (actor: Staff, path: string, key: string, body: object) =>
    createHash('sha256').update(`request\0${JSON.stringify(['PATCH', path, `staff:${actor.id}`, key, body])}`).digest();

  it('answers 409 unresolved for a stored claim without a result, however old, and leaves it alone', async () => {
    const { actor, edit, key, path, state } = await fixture();
    await db.query(`INSERT INTO idempotency_keys (scope, key, request_hash, created_at) VALUES ($1, $2, $3, now() - interval '30 days')`, [
      `staff:${actor.id}`,
      key,
      requestHash(actor, path, key, { description: 'Late shift', reason: 'Schedule' }),
    ]);
    expect((await edit().expect(409)).body).toMatchObject({ code: 'IDEMPOTENCY_OUTCOME_UNRESOLVED' });
    await edit('Different').expect(422);
    expect(await state()).toEqual({ ...unchanged, claims: 1 });
  });

  it('releases the claim of a transaction whose connection died before commit, so the retry runs once', async () => {
    const { edit, state } = await fixture();
    let lost: Promise<request.Response>;
    {
      await using gate = await lockTable(db, 'admin_audit_log', 'EXCLUSIVE');
      lost = edit().then((r) => r);
      await gate.arrived(1);
      await db.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%admin_audit_log%'`,
      );
      await gate.release();
    }
    expect((await lost).status).toBe(500);
    expect(await state()).toEqual(unchanged);
    await edit().expect(200);
    expect(await state()).toEqual(committed);
  });

  it('replays an upper-case retry of a lower-case key', async () => {
    const { actor, edit, key, state } = await fixture();
    const first = await edit().expect(200);
    expect((await edit('Late shift', actor, key.toUpperCase()).expect(200)).body).toEqual(first.body);
    expect(await state()).toEqual(committed);
  });
});

describe('route groups', () => {
  it('DELETE /admin/roles/:id: a failed result rolls back the delete and its audit; the retry deletes once and replays 204', async () => {
    const { actor, id, path } = await fixture();
    const key = randomUUID();
    const del = () => send(actor, 'delete', path, { reason: 'Unused' }, key);
    const deleted = async () => ({
      roles: await count('SELECT count(*)::int AS n FROM staff_roles WHERE id = $1', [id]),
      audits: await count(`SELECT count(*)::int AS n FROM admin_audit_log WHERE target_id = $1::uuid::text AND action = 'role.delete'`, [id]),
    });
    await failingReceipts(() => del().expect(500));
    expect(await deleted()).toEqual({ roles: 1, audits: 0 });
    await del().expect(204);
    await del().expect(204);
    expect(await deleted()).toEqual({ roles: 0, audits: 1 });
  });

  it('POST /admin/driver-verifications/:id/approve kicks the outbox once, after commit, and never on a replay', async () => {
    const verifier = await staffWithPerms('drivers.verify');
    const [{ id: driverId }] = await db.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [await uniquePhone(app)]);
    await db.query(`INSERT INTO drivers (user_id, vehicle_type, plate) VALUES ($1, 'moto', 'PP 1A-0001')`, [driverId]);
    const [{ id }] = await db.query<{ id: string }[]>(
      `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, licence_qr_text, expires_at)
       VALUES ($1, 'manual', 'submitted', '{"gesture": "nod", "digits": "0429"}', 'KHM-DL|0123456789|SOK DARA|1990-01-01', now() + interval '30 minutes')
       RETURNING id`,
      [driverId],
    );
    const events = () => count('SELECT count(*)::int AS n FROM outbox_events WHERE $1 = ANY(recipients)', [driverId]);
    const outbox = app.get(OutboxService);
    // The poll calls kick() too: stop it, so every call counted here is the writer's, and no drain claims the row
    clearInterval((outbox as unknown as { poll: NodeJS.Timeout }).poll);
    const seen: Promise<number>[] = [];
    const kick = jest.spyOn(outbox, 'kick').mockImplementation(() => void seen.push(events()));
    try {
      const key = randomUUID();
      const approve = () => send(verifier, 'post', `/admin/driver-verifications/${id}/approve`, {}, key);
      await failingReceipts(() => approve().expect(500));
      expect({ kicks: kick.mock.calls.length, events: await events() }).toEqual({ kicks: 0, events: 0 });
      // Each commit storing a result now takes 300 ms, so a kick made before it completes would count no row
      let original;
      try {
        await db.query(`CREATE FUNCTION slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NULL; END $$`);
        await db.query(`CREATE CONSTRAINT TRIGGER slow_commit AFTER UPDATE ON idempotency_keys DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION slow_commit()`);
        original = await approve().expect(200);
      } finally {
        await db.query('DROP TRIGGER IF EXISTS slow_commit ON idempotency_keys');
        await db.query('DROP FUNCTION IF EXISTS slow_commit');
      }
      expect(await Promise.all(seen)).toEqual([1]); // already committed and visible to another connection
      expect((await approve().expect(200)).body).toEqual(original.body);
      expect(kick).toHaveBeenCalledTimes(1);
    } finally {
      kick.mockRestore();
      outbox.onModuleInit();
    }
  });

  describe('POST /auth/refresh', () => {
    const refresh = (refreshToken: string, key?: string) => {
      const req = http().post('/auth/refresh');
      if (key) void req.set('Idempotency-Key', key);
      return req.send({ refreshToken });
    };

    it('rolls back the rotation when the result fails to store, so the retry rotates once and the family lives', async () => {
      const { tokens } = await signIn(app);
      const key = randomUUID();
      await failingReceipts(() => refresh(tokens.refreshToken, key).expect(500));
      const pair = (await refresh(tokens.refreshToken, key).expect(200)).body as TokenPair;
      expect((await refresh(tokens.refreshToken, key).expect(200)).body).toEqual(pair);
      const [row] = await db.query<{ response: Buffer }[]>('SELECT response FROM idempotency_keys WHERE key = $1', [key]);
      expect(row.response.toString('latin1')).not.toContain(pair.refreshToken);
      await refresh(pair.refreshToken).expect(200);
    });

    it('commits the family revocation for a reused token under a new key, answers 401 and keeps no claim', async () => {
      const { tokens } = await signIn(app);
      const rotated = (await refresh(tokens.refreshToken).expect(200)).body as TokenPair;
      const key = randomUUID();
      await refresh(tokens.refreshToken, key).expect(401);
      expect(await count('SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1', [key])).toBe(0);
      await refresh(rotated.refreshToken).expect(401);
    });

    it('answers two overlapping identical refreshes with one rotated pair and keeps the family alive', async () => {
      const { tokens } = await signIn(app);
      const key = randomUUID();
      await using gate = await lockTable(db, 'idempotency_keys', 'SHARE');
      const first = refresh(tokens.refreshToken, key).then((r) => r);
      await gate.arrived(1);
      const duplicate = refresh(tokens.refreshToken, key).then((r) => r);
      await gate.arrived(2);
      await gate.release();
      const [a, b] = await Promise.all([first, duplicate]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(b.body).toEqual(a.body);
      await refresh((a.body as TokenPair).refreshToken).expect(200);
    });
  });

  describe('rides', () => {
    const trip = { pickup: { lat: 11.5564, lng: 104.9282 }, dropoff: { lat: 11.5466, lng: 104.8441 }, vehicleType: 'moto' };
    const quote = (a: Actor, key?: string) => {
      const req = http().post('/quotes').set(a.auth);
      if (key) void req.set('Idempotency-Key', key);
      return req.send(trip);
    };
    const book = (a: Actor, quoteId: string, key: string) => http().post('/rides').set(a.auth).set('Idempotency-Key', key).send({ quoteId });
    const verifiedDriver = async () => {
      const me = await signIn(app);
      await http().post('/drivers/me').set(me.auth).send({ vehicleType: 'moto', plate: 'PP 2A-1234' }).expect(201);
      await db.query(`UPDATE drivers SET verification = 'verified' WHERE user_id = $1`, [me.id]);
      return signIn(app, me.phone); // a fresh token carries the driver role
    };

    it('POST /rides: a failed result books nothing; the retry books once and replays the ride', async () => {
      const rider = await signIn(app);
      const { id: quoteId } = (await quote(rider).expect(201)).body as Quote;
      const key = randomUUID();
      const rides = () => count('SELECT count(*)::int AS n FROM rides WHERE rider_id = $1', [rider.id]);
      await failingReceipts(() => book(rider, quoteId, key).expect(500));
      expect(await rides()).toBe(0);
      const original = await book(rider, quoteId, key).expect(201);
      expect((await book(rider, quoteId, key).expect(201)).body).toEqual(original.body);
      expect(await rides()).toBe(1);
    });

    it('POST /rides/:id/cancel by the driver: a failed result keeps the ride; the retry cancels once and replays', async () => {
      const rider = await signIn(app);
      const driver = await verifiedDriver();
      const { id: quoteId } = (await quote(rider).expect(201)).body as Quote;
      const ride = (await book(rider, quoteId, randomUUID()).expect(201)).body as Ride;
      await assign(app, driver, ride.id);
      const key = randomUUID();
      const cancel = () => http().post(`/rides/${ride.id}/cancel`).set(driver.auth).set('Idempotency-Key', key).send({ reason: 'rider_unreachable' });
      const state = async () =>
        (
          await db.query<{ status: string; cancels: number }[]>(
            `SELECT status, (SELECT count(*)::int FROM ride_events WHERE ride_id = $1 AND status = 'cancelled') AS cancels FROM rides WHERE id = $1`,
            [ride.id],
          )
        )[0];
      await failingReceipts(() => cancel().expect(500));
      expect(await state()).toEqual({ status: 'driver_assigned', cancels: 0 });
      const original = await cancel().expect(200);
      expect(original.body).toMatchObject({ status: 'cancelled' });
      expect((await cancel().expect(200)).body).toEqual(original.body);
      expect(await state()).toEqual({ status: 'cancelled', cancels: 1 });
    });

    it('POST /quotes: a failed result stores no quote; a replay answers without asking the route provider again', async () => {
      const rider = await signIn(app);
      const key = randomUUID();
      const quotes = () => count('SELECT count(*)::int AS n FROM quotes WHERE rider_id = $1', [rider.id]);
      const route = jest.spyOn(app.get(RouteProvider), 'route');
      try {
        await failingReceipts(() => quote(rider, key).expect(500));
        expect(await quotes()).toBe(0);
        const original = await quote(rider, key).expect(201);
        const calls = route.mock.calls.length;
        expect((await quote(rider, key).expect(201)).body).toEqual(original.body);
        expect(route).toHaveBeenCalledTimes(calls);
        expect(await quotes()).toBe(1);
      } finally {
        route.mockRestore();
      }
    });

    it('PUT /drivers/me/availability: a failed result keeps the driver offline; a retry and an already-there request replay', async () => {
      const driver = await verifiedDriver();
      const online = (key: string) => http().put('/drivers/me/availability').set(driver.auth).set('Idempotency-Key', key).send({ online: true });
      const moves = () => count('SELECT count(*)::int AS n FROM driver_availability_events WHERE driver_id = $1', [driver.id]);
      const key = randomUUID();
      await failingReceipts(() => online(key).expect(500));
      expect(await moves()).toBe(0);
      expect((await online(key).expect(200)).body).toEqual({ availability: 'available' });
      await online(key).expect(200);
      const already = randomUUID();
      expect((await online(already).expect(200)).body).toEqual({ availability: 'available' });
      expect((await online(already).expect(200)).body).toEqual({ availability: 'available' });
      expect(await moves()).toBe(1);
    });

    it('PUT /drivers/me/availability reads only through its transaction: no second pool connection while it holds one', async () => {
      const driver = await verifiedDriver();
      const put = (online: boolean) =>
        http().put('/drivers/me/availability').set(driver.auth).set('Idempotency-Key', randomUUID()).send({ online });
      const drivers = app.get(DriversService);
      const setOnline = drivers.setOnline.bind(drivers);
      const inside = new AsyncLocalStorage<true>();
      const checkouts: string[] = [];
      // A DataSource.query without a query runner checks out its own pool connection
      const query = jest.spyOn(db, 'query').mockImplementation(function (this: DataSource, ...args: Parameters<DataSource['query']>) {
        if (inside.getStore() && !args[2]) checkouts.push(args[0]);
        return DataSource.prototype.query.apply(this, args);
      });
      const run = jest.spyOn(drivers, 'setOnline').mockImplementation((...args) => inside.run(true, () => setOnline(...args)));
      try {
        await put(true).expect(200); // the move
        await put(true).expect(200); // already there
        await db.query(`UPDATE drivers SET availability = 'reserved' WHERE user_id = $1`, [driver.id]);
        await put(true).expect(409); // the move misses, and the re-read says why
      } finally {
        run.mockRestore();
        query.mockRestore();
      }
      expect(checkouts).toEqual([]);
    });
  });

  it('PUT /me/device-token: a failed result stores no token; the retry stores it once and replays 204', async () => {
    const user = await signIn(app);
    const key = randomUUID();
    const register = () => http().put('/me/device-token').set(user.auth).set('Idempotency-Key', key).send({ token: `fcm-${key}`, platform: 'android' });
    const tokens = () => count('SELECT count(*)::int AS n FROM device_tokens WHERE user_id = $1', [user.id]);
    await failingReceipts(() => register().expect(500));
    expect(await tokens()).toBe(0);
    await register().expect(204);
    await register().expect(204);
    expect(await tokens()).toBe(1);
  });
});

describe('routes that never store a replay', () => {
  it('POST /auth/otp/verify ignores an Idempotency-Key', async () => {
    const key = randomUUID();
    const phone = await uniquePhone(app);
    await http().post('/auth/otp/verify').set('Idempotency-Key', key).send({ phone, code: '000000' }).expect(200);
    expect(await count('SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1', [key])).toBe(0);
  });

  it('POST /admin/invites ignores an Idempotency-Key, so a retry is a second create (409), never the stored token', async () => {
    const inviterRole = await customRole(['staff.invite']);
    const roleId = await customRole(['rides.view'], [inviterRole]);
    const inviter = await staffWith([inviterRole]);
    const key = randomUUID();
    const body = { email: `invitee-${randomUUID()}@lern.example`, displayName: 'Invitee', roleId };
    await send(inviter, 'post', '/admin/invites', body, key).expect(201);
    await send(inviter, 'post', '/admin/invites', body, key).expect(409);
    expect(await count('SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1', [key])).toBe(0);
  });
});
