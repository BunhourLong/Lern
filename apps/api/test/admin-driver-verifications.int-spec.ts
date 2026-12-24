import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import {
  type AdminDriverVerificationDetail,
  type AdminDriverVerificationListPage,
  adminDriverVerificationDetailSchema,
  adminDriverVerificationListPageSchema,
  DRIVER_UPDATED_EVENT,
  type TokenPair,
} from '@lern/contracts';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { OutboxService } from '../src/outbox/outbox.service';
import { type Actor, bootApp, signIn, uniquePhone } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// Staff review of driver verification attempts (M7.A5a). Attempts reach `submitted` only through M7.2, so they are
// seeded by SQL here.
let app: INestApplication<App>;
let url: string;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const { send, superAdmin, staffWithPerms } = staffHelpers(() => app);
const ROUTE = '/admin/driver-verifications';
const get = (path: string, s: Staff) => http().get(path).set('cookie', s.cookie);
const approve = (s: Staff, id: string, body?: object, key?: string) => send(s, 'post', `${ROUTE}/${id}/approve`, body, key);
const refuse = (s: Staff, id: string, body?: object, key?: string) => send(s, 'post', `${ROUTE}/${id}/refuse`, body, key);
const verifier = () => staffWithPerms('drivers.verify');

// A pending driver (applied, never reviewed) whose token carries the driver role
async function driver(): Promise<Actor> {
  const a = await signIn(app);
  await http().post('/drivers/me').set(a.auth).send({ vehicleType: 'moto', plate: 'PP 1A-0001' }).expect(HttpStatus.CREATED);
  const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
  return { ...a, tokens, auth: { authorization: `Bearer ${tokens.accessToken}` } };
}
// A driver row only, for tests that never act as the driver
async function bareDriver(): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [await uniquePhone(app)]);
  await sql(`INSERT INTO drivers (user_id, vehicle_type, plate) VALUES ($1, 'moto', 'PP 1A-0001')`, [id]);
  return id;
}

const QR = 'KHM-DL|0123456789|SOK DARA|1990-01-01';
// An attempt written straight to the table; created_at defaults to the database clock
async function seed(driverId: string, status: string, createdAt?: string): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>(
    `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, licence_qr_text, decided_at, expires_at, created_at)
     VALUES ($1, 'manual', $2::text, '{"gesture": "nod", "digits": "0429"}', $3,
             CASE WHEN $2::text IN ('approved', 'rejected') THEN now() END, now() + interval '30 minutes', coalesce($4::timestamptz, now()))
     RETURNING id`,
    [driverId, status, QR, createdAt ?? null],
  );
  return id;
}

const attempt = async (id: string) =>
  (
    await sql<{ status: string; decidedBy: string | null; decided: boolean; decisionReason: string | null }[]>(
      `SELECT status, decided_by AS "decidedBy", decided_at IS NOT NULL AS decided, decision_reason AS "decisionReason"
       FROM driver_verifications WHERE id = $1`,
      [id],
    )
  )[0];
const verification = async (driverId: string) =>
  (await sql<{ verification: string }[]>('SELECT verification FROM drivers WHERE user_id = $1', [driverId]))[0].verification;
const audit = (id: string) =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id AS "staffUserId", action, permission, target_type AS "targetType", target_id AS "targetId", reason, before, after
     FROM admin_audit_log WHERE target_type = 'driver_verification' AND target_id = $1 ORDER BY id`,
    [id],
  );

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
    app.get(OutboxService).kick(); // the sentinel's writer: don't wait for the poll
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

describe('GET queue', () => {
  it('lists only submitted attempts, oldest first, in keyset pages that tie-break on id', async () => {
    const s = await verifier();
    // Older than anything other tests write, so these come first
    const at = (sec: number) => new Date(Date.UTC(2001, 0, 1, 0, 0, sec)).toISOString();
    const mine = [
      await seed(await bareDriver(), 'submitted', at(10)),
      await seed(await bareDriver(), 'submitted', at(20)),
      await seed(await bareDriver(), 'submitted', at(20)),
      await seed(await bareDriver(), 'submitted', at(30)),
      await seed(await bareDriver(), 'submitted', at(40)),
    ];
    const expected = [mine[0], ...[mine[1], mine[2]].sort(), mine[3], mine[4]];
    for (const status of ['pending_capture', 'approved', 'rejected', 'expired']) await seed(await bareDriver(), status, at(5));
    const seen: AdminDriverVerificationListPage['items'] = [];
    let cursor: string | null = null;
    do {
      const res = await get(`${ROUTE}?limit=2${cursor ? `&cursor=${cursor}` : ''}`, s);
      expect(res.status).toBe(HttpStatus.OK);
      const page = adminDriverVerificationListPageSchema.parse(res.body);
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && seen.length < 5);
    expect(seen.slice(0, 5).map((i) => i.id)).toEqual(expected);
    expect(seen[0]).toEqual({ id: mine[0], driverId: expect.any(String) as string, provider: 'manual', createdAt: at(10) });
    expect(Object.keys(seen[0]).sort()).toEqual(['createdAt', 'driverId', 'id', 'provider']);
  });

  it('is 401 without a session, 403 without drivers.verify, 400 for a bad limit or cursor', async () => {
    expect((await http().get(ROUTE)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await get(ROUTE, await staffWithPerms('drivers.view'))).status).toBe(HttpStatus.FORBIDDEN);
    const s = await verifier();
    for (const q of ['limit=0', 'limit=101', 'cursor=!!', 'cursor=abc']) expect([q, (await get(`${ROUTE}?${q}`, s)).status]).toEqual([q, HttpStatus.BAD_REQUEST]);
  });
});

describe('GET detail', () => {
  it('shows the attempt with the raw licence QR text and the driver state, never a phone', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'submitted');
    const res = await get(`${ROUTE}/${id}`, await verifier());
    expect(res.status).toBe(HttpStatus.OK);
    const body = adminDriverVerificationDetailSchema.parse(res.body);
    expect(body).toEqual({
      id,
      driverId: d,
      provider: 'manual',
      status: 'submitted',
      livenessPrompt: { gesture: 'nod', digits: '0429' },
      licenceQrText: QR,
      expiresAt: expect.any(String) as string,
      decisionReason: null,
      refusalReason: null,
      decidedBy: null,
      decidedAt: null,
      createdAt: expect.any(String) as string,
      driver: { userId: d, verification: 'pending' },
    });
    expect(JSON.stringify(res.body)).not.toContain('+855');
  });

  it('is 404 for an unknown id, 400 for a malformed one, 403 without drivers.verify', async () => {
    const s = await verifier();
    expect((await get(`${ROUTE}/${randomUUID()}`, s)).status).toBe(HttpStatus.NOT_FOUND);
    expect((await get(`${ROUTE}/not-a-uuid`, s)).status).toBe(HttpStatus.BAD_REQUEST);
    const id = await seed(await bareDriver(), 'submitted');
    expect((await get(`${ROUTE}/${id}`, await staffWithPerms('drivers.view'))).status).toBe(HttpStatus.FORBIDDEN);
  });
});

describe('approve', () => {
  it('approves the attempt and the driver, keeps the note out of the driver’s view, announces and audits once', async () => {
    const d = await driver();
    const events = await listen(d);
    const id = await seed(d.id, 'submitted');
    const s = await verifier();
    const res = await approve(s, id, { reason: 'internal: photo matches licence' });
    expect(res.status).toBe(HttpStatus.OK);
    expect(adminDriverVerificationDetailSchema.parse(res.body)).toMatchObject({
      id,
      status: 'approved',
      decidedBy: s.id,
      decidedAt: expect.any(String) as string,
      decisionReason: null,
      driver: { userId: d.id, verification: 'verified' },
    });
    expect(await attempt(id)).toEqual({ status: 'approved', decidedBy: s.id, decided: true, decisionReason: null });
    expect(await verification(d.id)).toBe('verified');
    expect(await events(2)).toEqual([{}, { sentinel: true }]);
    expect(await audit(id)).toEqual([
      {
        staffUserId: s.id,
        action: 'driver_verification.approve',
        permission: 'drivers.verify',
        targetType: 'driver_verification',
        targetId: id,
        reason: 'internal: photo matches licence',
        before: { status: 'submitted', driverVerification: 'pending' },
        after: { status: 'approved', driverVerification: 'verified' },
      },
    ]);
    const mine = await http().get('/drivers/me/verification').set(d.auth);
    expect(mine.body).toMatchObject({ id, status: 'approved', decisionReason: null });
    expect(JSON.stringify(mine.body)).not.toContain('internal');
  });

  it('approves without a body', async () => {
    const id = await seed(await bareDriver(), 'submitted');
    expect((await approve(await verifier(), id)).status).toBe(HttpStatus.OK);
    expect((await audit(id))[0]).toMatchObject({ reason: null });
  });

  // Postgres matches the uuid in any case, but the audit log's target_id is text the audit search matches exactly
  it('audits an uppercase attempt id under its lowercase form', async () => {
    const id = await seed(await bareDriver(), 'submitted');
    expect((await refuse(await verifier(), id.toUpperCase(), { reason: 'r' })).status).toBe(HttpStatus.OK);
    expect(await audit(id)).toHaveLength(1);
  });

  it('replays a retried Idempotency-Key: same answer, one decision, one audit line', async () => {
    const id = await seed(await bareDriver(), 'submitted');
    const s = await verifier();
    const key = randomUUID();
    const first = await approve(s, id, {}, key);
    expect(first.status).toBe(HttpStatus.OK);
    const again = await approve(s, id, {}, key);
    expect([again.status, again.body]).toEqual([HttpStatus.OK, first.body]);
    expect(await audit(id)).toHaveLength(1);
  });
});

describe('refuse', () => {
  it('needs a written reason, and changes nothing without one', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'submitted');
    const s = await verifier();
    for (const body of [undefined, {}, { reason: '' }, { reason: '   ' }]) {
      expect([body, (await refuse(s, id, body)).status]).toEqual([body, HttpStatus.BAD_REQUEST]);
    }
    expect(await attempt(id)).toMatchObject({ status: 'submitted', decided: false });
    expect(await audit(id)).toEqual([]);
  });

  it('rejects the attempt with a staff-only note, keeps the driver pending so they can start again', async () => {
    const d = await driver();
    const events = await listen(d);
    const id = await seed(d.id, 'submitted');
    const s = await verifier();
    const res = await refuse(s, id, { reason: 'Licence photo is blurred' });
    expect(res.status).toBe(HttpStatus.OK);
    expect(adminDriverVerificationDetailSchema.parse(res.body)).toMatchObject({
      status: 'rejected',
      decidedBy: s.id,
      decisionReason: 'Licence photo is blurred',
      driver: { userId: d.id, verification: 'pending' },
    });
    expect(await attempt(id)).toEqual({ status: 'rejected', decidedBy: s.id, decided: true, decisionReason: 'Licence photo is blurred' });
    expect(await verification(d.id)).toBe('pending');
    expect(await events(2)).toEqual([{}, { sentinel: true }]);
    expect(await audit(id)).toEqual([
      {
        staffUserId: s.id,
        action: 'driver_verification.refuse',
        permission: 'drivers.verify',
        targetType: 'driver_verification',
        targetId: id,
        reason: 'Licence photo is blurred',
        before: { status: 'submitted', driverVerification: 'pending' },
        after: { status: 'rejected', driverVerification: 'pending', refusalReason: 'other' },
      },
    ]);
    expect((await http().get('/drivers/me/verification').set(d.auth)).body).toMatchObject({
      id,
      status: 'rejected',
      decisionReason: null,
    });
    const again = await http().post('/drivers/me/verification').set(d.auth).set('Idempotency-Key', randomUUID()).send({});
    expect(again.status).toBe(HttpStatus.CREATED);
  });
});

describe('conflicts', () => {
  const conflict = (code: string, extra: object) => ({ statusCode: HttpStatus.CONFLICT, code, message: expect.any(String) as string, ...extra });

  it('answers a second approval with 409, the driver already verified', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'submitted');
    expect((await approve(await verifier(), id)).status).toBe(HttpStatus.OK);
    const res = await approve(await verifier(), id);
    expect([res.status, res.body]).toEqual([HttpStatus.CONFLICT, conflict('DRIVER_NOT_PENDING', { verification: 'verified' })]);
    expect(await audit(id)).toHaveLength(1);
  });

  it('refuses nothing after an approval: 409 with the attempt as it is, driver stays verified', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'submitted');
    const first = await verifier();
    expect((await approve(first, id)).status).toBe(HttpStatus.OK);
    const res = await refuse(await verifier(), id, { reason: 'changed my mind' });
    expect(res.status).toBe(HttpStatus.CONFLICT);
    expect(res.body).toEqual(conflict('VERIFICATION_NOT_SUBMITTED', { attempt: expect.objectContaining({ id, status: 'approved', decidedBy: first.id }) as unknown }));
    expect(adminDriverVerificationDetailSchema.parse((res.body as { attempt: unknown }).attempt).decisionReason).toBeNull();
    expect(await attempt(id)).toEqual({ status: 'approved', decidedBy: first.id, decided: true, decisionReason: null });
    expect(await verification(d)).toBe('verified');
    expect(await audit(id)).toHaveLength(1);
  });

  it('decides nothing on an attempt still waiting for its capture', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'pending_capture');
    const s = await verifier();
    const res = await approve(s, id);
    expect([res.status, res.body]).toEqual([
      HttpStatus.CONFLICT,
      conflict('VERIFICATION_NOT_SUBMITTED', { attempt: expect.objectContaining({ id, status: 'pending_capture' }) as unknown }),
    ]);
    expect((await refuse(s, id, { reason: 'r' })).status).toBe(HttpStatus.CONFLICT);
    expect(await attempt(id)).toMatchObject({ status: 'pending_capture', decided: false });
    expect(await verification(d)).toBe('pending');
    expect(await audit(id)).toEqual([]);
  });

  it('never approves a suspended driver: 409, nothing written, no event', async () => {
    const d = await driver();
    const events = await listen(d);
    const id = await seed(d.id, 'submitted');
    await sql(`UPDATE drivers SET verification = 'suspended' WHERE user_id = $1`, [d.id]);
    const res = await approve(await verifier(), id);
    expect([res.status, res.body]).toEqual([HttpStatus.CONFLICT, conflict('DRIVER_NOT_PENDING', { verification: 'suspended' })]);
    expect(await attempt(id)).toMatchObject({ status: 'submitted', decided: false });
    expect(await verification(d.id)).toBe('suspended');
    expect(await audit(id)).toEqual([]);
    expect(await events(1)).toEqual([{ sentinel: true }]);
  });
});

describe('authority', () => {
  it('keeps staff off their own driver account, super admin included, and writes nothing', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'submitted');
    const s = await verifier();
    const sa = await superAdmin();
    for (const who of [s, sa]) {
      await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [who.id, d]);
      expect((await approve(who, id)).status).toBe(HttpStatus.FORBIDDEN);
      expect((await refuse(who, id, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
      await sql('UPDATE staff_users SET linked_user_id = NULL WHERE id = $1', [who.id]);
    }
    expect(await attempt(id)).toMatchObject({ status: 'submitted', decided: false });
    expect(await verification(d)).toBe('pending');
    expect(await audit(id)).toEqual([]);
  });

  it('hides the staff-only note on their own attempt from staff, super admin included', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'submitted');
    const note = 'internal: licence looks edited';
    const other = await verifier();
    expect((await refuse(other, id, { reason: note })).status).toBe(HttpStatus.OK);
    for (const who of [await verifier(), await superAdmin()]) {
      await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [who.id, d]);
      const res = await get(`${ROUTE}/${id}`, who);
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify(res.body)).not.toContain(note);
      expect((await get(`${ROUTE}/${randomUUID()}`, who)).status).toBe(HttpStatus.NOT_FOUND);
      await sql('UPDATE staff_users SET linked_user_id = NULL WHERE id = $1', [who.id]);
    }
    const res = await get(`${ROUTE}/${id}`, other);
    expect([res.status, (res.body as AdminDriverVerificationDetail).decisionReason]).toEqual([HttpStatus.OK, note]);
  });

  it('is 403 without drivers.verify and 404 for an unknown attempt', async () => {
    const id = await seed(await bareDriver(), 'submitted');
    const viewer = await staffWithPerms('drivers.view');
    expect((await approve(viewer, id)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await refuse(viewer, id, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    const s = await verifier();
    expect((await approve(s, randomUUID())).status).toBe(HttpStatus.NOT_FOUND);
    expect((await refuse(s, 'nope', { reason: 'r' })).status).toBe(HttpStatus.BAD_REQUEST);
    expect(await attempt(id)).toMatchObject({ status: 'submitted' });
  });

  // The guard passed with the role; the decision re-reads it after its own locks
  it('refuses an approval whose role was taken away while it waited', async () => {
    const d = await bareDriver();
    const id = await seed(d, 'submitted');
    const s = await verifier();
    // EXCLUSIVE lets the guard's reads through and holds lockActor's FOR SHARE
    await using gate = await lockTable(db(), 'staff_users', 'EXCLUSIVE');
    const pending = approve(s, id).then((r) => r);
    await gate.arrived(1);
    await gate.manager.query('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [s.id]);
    await gate.release();
    expect((await pending).status).toBe(HttpStatus.FORBIDDEN);
    expect(await attempt(id)).toMatchObject({ status: 'submitted', decided: false });
    expect(await verification(d)).toBe('pending');
    expect(await audit(id)).toEqual([]);
  });
});

// Different staff, different keys, approve and refuse mixed: idempotency can't merge them, the drivers row lock and the
// guarded UPDATE must. Gate: an exclusive lock on drivers holds every decision at its FOR UPDATE until all N arrived.
// N + gate + monitor fit the pool of 10.
describe('race', () => {
  const N = 8;
  beforeAll(() => Promise.all(Array.from({ length: N + 2 }, () => sql('SELECT 1'))));

  it(`decides an attempt once for ${N} parallel approvals and refusals`, async () => {
    const staff: Staff[] = [];
    for (let i = 0; i < N; i++) staff.push(await verifier());
    for (let round = 0; round < 5; round++) {
      const d = await driver();
      const events = await listen(d);
      const id = await seed(d.id, 'submitted');
      await using gate = await lockTable(db(), 'drivers');
      const racing = staff.map((s, i) => (i % 2 ? refuse(s, id, { reason: `no ${i}` }, randomUUID()) : approve(s, id, {}, randomUUID())).then((r) => r));
      await gate.arrived(N);
      await gate.release();
      const res = await Promise.all(racing);
      expect(res.map((r) => r.status).sort()).toEqual([HttpStatus.OK, ...Array<number>(N - 1).fill(HttpStatus.CONFLICT)]);
      // Sorted by status: the one 200, then the 409s
      const [winner, ...losers] = [...res].sort((a, b) => a.status - b.status);
      for (const r of losers) expect(['DRIVER_NOT_PENDING', 'VERIFICATION_NOT_SUBMITTED']).toContain((r.body as { code: string }).code);
      const won = winner.body as AdminDriverVerificationDetail;
      const approved = won.status === 'approved';
      expect(await attempt(id)).toMatchObject({ status: won.status, decidedBy: won.decidedBy, decided: true });
      expect(await verification(d.id)).toBe(approved ? 'verified' : 'pending');
      expect((await audit(id)).map((a) => [a.staffUserId, a.action])).toEqual([
        [won.decidedBy, approved ? 'driver_verification.approve' : 'driver_verification.refuse'],
      ]);
      expect(await events(2)).toEqual([{}, { sentinel: true }]);
    }
  });
});
