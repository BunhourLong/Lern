import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { type RideStatus, verificationRefusalReasonSchema } from '@lern/contracts';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { RidesRepository } from '../src/rides/rides.repository';
import { bootApp, signIn, uniquePhone } from './support/actors';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// Staff read one driver's state, verification history, rides, ratings and balance (M7.A6c). Data is seeded by SQL.
let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const sql = <T = unknown>(query: string, params: unknown[] = []) => app.get(DataSource).query<T>(query, params);
const { sessionFor, superAdmin, staffWith, customRole, staffWithPerms } = staffHelpers(() => app);

const ALL = ['drivers.view', 'rides.view', 'users.view', 'ledger.view'];
const ROUTES = [
  { path: '', needs: ['drivers.view'] },
  { path: '/verifications', needs: ['drivers.view'] },
  { path: '/rides', needs: ['drivers.view', 'rides.view'] },
  { path: '/ratings', needs: ['drivers.view', 'users.view'] },
  { path: '/balance', needs: ['drivers.view', 'ledger.view'] },
];
const PAGED = ['/verifications', '/rides', '/ratings'];
const DAY_MS = 86_400_000;
const PLATE = 'PP 9Z-7777';

const get = (s: Staff, userId: string, path = '') => http().get(`/admin/drivers/${userId}${path}`).set('cookie', s.cookie);
const ok = async <T = Record<string, unknown>>(s: Staff, userId: string, path = ''): Promise<T> =>
  (await get(s, userId, path).expect(HttpStatus.OK)).body as T;

type Page = { items: Record<string, unknown>[]; nextCursor: string | null };
type RidesBody = Page & { current: { id: string } | null };

async function user(): Promise<{ id: string; phone: string }> {
  const phone = await uniquePhone(app);
  const [{ id }] = await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [phone]);
  return { id, phone };
}
async function driver(): Promise<{ id: string; phone: string }> {
  const u = await user();
  await sql(`INSERT INTO drivers (user_id, vehicle_type, plate, verification) VALUES ($1, 'moto', $2, 'verified')`, [u.id, PLATE]);
  return u;
}

// One ride with its quote; `at` is an exact instant, otherwise daysAgo counts back on the DB clock
async function ride(
  driverId: string,
  status: RideStatus = 'completed',
  { at = null, daysAgo = 0, riderId }: { at?: string | null; daysAgo?: number; riderId?: string } = {},
): Promise<string> {
  const rider = riderId ?? (await user()).id;
  const [{ id }] = await sql<{ id: string }[]>(
    `WITH q AS (
       INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency, surge_bp,
                           breakdown, rate_card_id, expires_at)
       VALUES ($1, 'SRID=4326;POINT(104.912345 11.523456)', 'SRID=4326;POINT(104.834567 11.545678)', 'moto', 2000, 400, 7531, 'KHR',
               10000, '{"tripMinor": 7531, "surgeMinor": 0, "bookingFeeMinor": 0}',
               (SELECT id FROM rate_cards WHERE vehicle_type = 'moto' LIMIT 1), now())
       RETURNING id, pickup, dropoff
     )
     INSERT INTO rides (rider_id, driver_id, quote_id, status, version, vehicle_type, pickup, dropoff, fare_minor, currency,
                        commission_bp, commission_minor, cancel_reason, created_at)
     SELECT $1, $2, id, $3::text, 5, 'moto', pickup, dropoff, 7531, 'KHR', 1500, 1129,
            CASE WHEN $3::text = 'cancelled' THEN 'changed_mind' END, coalesce($4::timestamptz, now() - make_interval(days => $5::int))
     FROM q RETURNING id`,
    [rider, driverId, status, at, daysAgo],
  );
  return id;
}

async function rating(rideId: string, from: string, to: string, stars: number, comment: string | null = null, at: string | null = null) {
  await sql(
    `INSERT INTO ratings (ride_id, from_user, to_user, stars, comment, created_at)
     VALUES ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()))`,
    [rideId, from, to, stars, comment, at],
  );
}
// A finished ride the rider rated the driver for
async function ratedRide(driverId: string, stars: number, comment: string | null = null, at: string | null = null): Promise<string> {
  const rider = (await user()).id;
  const id = await ride(driverId, 'completed', { riderId: rider });
  await rating(id, rider, driverId, stars, comment, at);
  return id;
}

async function debit(driverId: string, amountMinor: number, currency = 'KHR') {
  await sql(`INSERT INTO driver_ledger_entries (driver_id, ride_id, kind, amount_minor, currency) VALUES ($1, $2, 'commission', $3, $4)`, [
    driverId,
    await ride(driverId),
    amountMinor,
    currency,
  ]);
}

async function attempt(driverId: string, status: string, { at = null, decidedBy = null }: { at?: string | null; decidedBy?: string | null } = {}) {
  const decided = status === 'rejected';
  const [{ id }] = await sql<{ id: string }[]>(
    `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, licence_qr_text, decision_reason, refusal_reason,
                                       decided_by, decided_at, expires_at, created_at)
     VALUES ($1, 'manual', $2, '{"prompt": "secret-prompt"}', 'secret-licence', 'secret-note', $3, $4,
             CASE WHEN $5 THEN now() END, now() - interval '1 minute', coalesce($6::timestamptz, now()))
     RETURNING id`,
    [driverId, status, decided ? verificationRefusalReasonSchema.options[0] : null, decidedBy, decided, at],
  );
  return id;
}

// One driver with something in every view
async function seeded() {
  const d = await driver();
  const reviewer = await superAdmin();
  const riderUser = await user();
  await attempt(d.id, 'rejected', { decidedBy: reviewer.id });
  const finished = await ride(d.id, 'completed', { riderId: riderUser.id });
  await rating(finished, riderUser.id, d.id, 5, 'seeded-comment-xyz');
  await ride(d.id, 'in_progress', { riderId: riderUser.id });
  await debit(d.id, -4321);
  return { d, riderUser, reviewer };
}

beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.init();
});
afterAll(() => app.close());

describe('access', () => {
  it('gives drivers.view the driver and nothing behind the other permissions', async () => {
    const { d } = await seeded();
    const s = await staffWithPerms('drivers.view');
    const res = await get(s, d.id).expect(HttpStatus.OK);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      userId: d.id,
      vehicleType: 'moto',
      plate: PLATE,
      verification: 'verified',
      availability: 'offline',
      appliedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) as string,
    });
    for (const [path, permission] of [['/rides', 'rides.view'], ['/ratings', 'users.view'], ['/balance', 'ledger.view']]) {
      const refused = await get(s, d.id, path).expect(HttpStatus.FORBIDDEN);
      for (const value of [PLATE, '7531', 'seeded-comment-xyz', '4321', d.phone]) expect(refused.text).not.toContain(value);
      await ok(await staffWithPerms('drivers.view', permission), d.id, path);
    }
  });

  it('refuses each route without any one of its permissions, holding all the others', async () => {
    const { id } = await driver();
    for (const { path, needs } of ROUTES) {
      for (const missing of needs) {
        const s = await staffWithPerms(...ALL.filter((p) => p !== missing));
        await get(s, id, path).expect(HttpStatus.FORBIDDEN);
      }
      await ok(await staffWithPerms(...needs), id, path);
    }
  });

  it('needs a staff session: no cookie and app tokens are 401', async () => {
    const { id } = await driver();
    const rider = await signIn(app);
    const own = await signIn(app);
    await http().post('/drivers/me').set(own.auth).send({ vehicleType: 'moto', plate: PLATE }).expect(HttpStatus.CREATED);
    for (const { path } of ROUTES) {
      await http().get(`/admin/drivers/${id}${path}`).expect(HttpStatus.UNAUTHORIZED);
      await http().get(`/admin/drivers/${id}${path}`).set(rider.auth).expect(HttpStatus.UNAUTHORIZED);
      await http().get(`/admin/drivers/${own.id}${path}`).set(own.auth).expect(HttpStatus.UNAUTHORIZED);
    }
  });

  it('stops at the next request once the role or its permission is taken away', async () => {
    const { id } = await driver();
    const unassigned = await staffWithPerms(...ALL);
    const role = await customRole(ALL);
    const stripped = await staffWith([role]);
    for (const { path } of ROUTES) await ok(unassigned, id, path);
    await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [unassigned.id]);
    await sql(`DELETE FROM staff_role_permissions WHERE role_id = $1 AND permission = 'drivers.view'`, [role]);
    for (const { path } of ROUTES) {
      await get(unassigned, id, path).expect(HttpStatus.FORBIDDEN);
      await get(stripped, id, path).expect(HttpStatus.FORBIDDEN);
    }
  });

  it('refuses staff their own driver account, super admin included', async () => {
    const other = await driver();
    for (const s of [await staffWithPerms(...ALL), await superAdmin()]) {
      const own = await driver();
      await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, own.id]);
      const again = await sessionFor(s.id);
      for (const { path } of ROUTES) {
        await get(again, own.id, path).expect(HttpStatus.FORBIDDEN);
        await get(again, own.id.toUpperCase(), path).expect(HttpStatus.FORBIDDEN);
        await ok(again, other.id, path);
      }
    }
  });

  it('answers an unknown user and a non-driver alike, and refuses a malformed id', async () => {
    const s = await superAdmin();
    const rider = await user();
    for (const { path } of ROUTES) {
      for (const id of [randomUUID(), rider.id]) {
        const res = await get(s, id, path).expect(HttpStatus.NOT_FOUND);
        expect(res.body).toMatchObject({ message: 'Driver not found' });
      }
      await get(s, 'not-a-uuid', path).expect(HttpStatus.BAD_REQUEST);
    }
  });
});

describe('what the answers hold', () => {
  it('has no phone, note, licence text, place, rider, commission or staff id', async () => {
    const { d, riderUser, reviewer } = await seeded();
    const s = await superAdmin();
    const bodies = [];
    for (const { path } of ROUTES) bodies.push((await get(s, d.id, path).expect(HttpStatus.OK)).text);
    for (const secret of [d.phone, riderUser.phone, riderUser.id, reviewer.id, 'secret-note', 'secret-licence', 'secret-prompt', '104.912345', '104.834567']) {
      for (const body of bodies) expect(body).not.toContain(secret);
    }
    const [detail, verifications, rides, ratings, balance] = bodies.map((b) => JSON.parse(b) as Record<string, unknown>);
    const keys = (o: unknown) => Object.keys(o as object).sort();
    expect(keys(detail)).toEqual(['appliedAt', 'availability', 'plate', 'userId', 'vehicleType', 'verification']);
    expect(keys(verifications)).toEqual(['items', 'nextCursor']);
    expect(keys((verifications as Page).items[0])).toEqual(['createdAt', 'decidedAt', 'id', 'provider', 'refusalReason', 'status']);
    const rideKeys = ['createdAt', 'fare', 'id', 'status', 'vehicleType'];
    expect(keys(rides)).toEqual(['current', 'items', 'nextCursor']);
    expect(keys((rides as RidesBody).current)).toEqual(rideKeys);
    expect(keys((rides as Page).items[0])).toEqual(rideKeys);
    expect(keys(ratings)).toEqual(['average', 'count', 'items', 'nextCursor']);
    expect(keys((ratings as Page).items[0])).toEqual(['comment', 'createdAt', 'stars']);
    expect(balance).toEqual({ balanceMinor: -4321, currency: 'KHR' });
  });

  it('reads a capture past its window as expired, and a refusal by its code only', async () => {
    const d = await driver();
    const refused = await attempt(d.id, 'rejected', { at: '2026-01-01T00:00:00Z' });
    const stale = await attempt(d.id, 'pending_capture');
    const { items } = await ok<Page>(await staffWithPerms('drivers.view'), d.id, '/verifications');
    expect(items).toEqual([
      expect.objectContaining({ id: stale, status: 'expired', refusalReason: null, decidedAt: null }),
      expect.objectContaining({ id: refused, status: 'rejected', refusalReason: verificationRefusalReasonSchema.options[0] }),
    ]);
  });

  it('counts only the ratings the person got as the driver', async () => {
    const d = await driver();
    const s = await staffWithPerms('drivers.view', 'users.view');
    expect(await ok(s, d.id, '/ratings')).toEqual({ count: 0, average: null, items: [], nextCursor: null });
    for (const stars of [5, 4, 4]) await ratedRide(d.id, stars);
    // The same person riding, rated by the other driver
    const other = await driver();
    await rating(await ride(other.id, 'completed', { riderId: d.id }), other.id, d.id, 1, 'as a rider');
    // And one the driver gave, on their own ride
    const rider = (await user()).id;
    await rating(await ride(d.id, 'completed', { riderId: rider }), d.id, rider, 1, 'given by the driver');
    const res = await ok<Page & { count: number; average: number }>(s, d.id, '/ratings');
    expect([res.count, res.average, res.items.length]).toEqual([3, 4.33, 3]);
    // The summary covers every rating, not the page
    expect(await ok(s, d.id, '/ratings?limit=1')).toMatchObject({ count: 3, average: 4.33 });
  });

  it('sums the riel ledger: zero, then a debt, never cents', async () => {
    const d = await driver();
    const s = await staffWithPerms('drivers.view', 'ledger.view');
    expect(await ok(s, d.id, '/balance')).toEqual({ balanceMinor: 0, currency: 'KHR' });
    await debit(d.id, -1000);
    await debit(d.id, -500);
    await debit(d.id, -999, 'USD');
    expect(await ok(s, d.id, '/balance')).toEqual({ balanceMinor: -1500, currency: 'KHR' });
  });
});

// Two rows on the same instant, others a microsecond apart
const TIMES = ['000000', '000001', '000001', '000002', '000003'].map((us) => `2026-03-01T00:00:00.${us}Z`);
const newestFirst = (rows: { id: string; at: string }[]) =>
  [...rows].sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1)).map((r) => r.id);
// Limit 3 ends the first page between the two tied rows, so only the id tie-break reaches the second one
async function walk(s: Staff, userId: string, path: string, idOf: 'id' | 'comment'): Promise<unknown[]> {
  const seen: unknown[] = [];
  let cursor = '';
  // Bounded: a cursor that stops advancing fails the comparison instead of looping
  for (let pages = 0; pages < 10; pages++) {
    const page = await ok<Page>(s, userId, `${path}?limit=3${cursor}`);
    seen.push(...page.items.map((i) => i[idOf]));
    if (page.nextCursor === null) break;
    cursor = `&cursor=${page.nextCursor}`;
  }
  return seen;
}

describe('paging', () => {
  it('walks verifications, rides and ratings without a gap or a repeat', async () => {
    const d = await driver();
    const s = await staffWithPerms(...ALL);
    const attempts = [];
    const rides = [];
    const ratings = [];
    for (const at of TIMES) {
      attempts.push({ id: await attempt(d.id, 'expired', { at }), at });
      rides.push({ id: await ride(d.id, 'cancelled', { at }), at });
      const rider = (await user()).id;
      // Rated rides are dated elsewhere in the ride list, and carry their own id as the comment
      const id = await ride(d.id, 'completed', { at: '2025-01-01T00:00:00Z', riderId: rider });
      await rating(id, rider, d.id, 5, id, at);
      ratings.push({ id, at });
    }
    expect(await walk(s, d.id, '/verifications', 'id')).toEqual(newestFirst(attempts));
    expect(await walk(s, d.id, '/ratings', 'comment')).toEqual(newestFirst(ratings));
    const older = newestFirst(ratings.map((r) => ({ id: r.id, at: '2025' })));
    expect(await walk(s, d.id, '/rides', 'id')).toEqual([...newestFirst(rides), ...older]);
  });

  it('refuses a bad cursor and a limit outside 1..100', async () => {
    const { id } = await driver();
    const s = await staffWithPerms(...ALL);
    for (const path of PAGED) {
      for (const query of ['cursor=nonsense', 'limit=0', 'limit=101']) await get(s, id, `${path}?${query}`).expect(HttpStatus.BAD_REQUEST);
    }
  });
});

describe('rides', () => {
  const cursorAt = (daysAgo: number) =>
    Buffer.from(
      JSON.stringify({ at: new Date(Date.now() - daysAgo * DAY_MS).toISOString().replace('Z', '000Z'), id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' }),
    ).toString('base64url');
  const ids = (p: Page) => p.items.map((i) => i.id);

  it('keeps customer service to 90 days, the current ride included', async () => {
    const d = await driver();
    const recent = await ride(d.id, 'completed', { daysAgo: 89 });
    const old = await ride(d.id, 'completed', { daysAgo: 91 });
    const oldActive = await ride(d.id, 'in_progress', { daysAgo: 91 });
    const [{ id: cs }] = await sql<{ id: string }[]>(`SELECT id FROM staff_roles WHERE slug = 'customer_service'`);
    const s = await staffWith([cs, await customRole(['drivers.view'])]);

    const windowed = await ok<RidesBody>(s, d.id, '/rides');
    expect([windowed.current, ids(windowed)]).toEqual([null, [recent]]);
    expect(ids(await ok<Page>(s, d.id, `/rides?cursor=${cursorAt(-1)}`))).toEqual([recent]);
    expect(ids(await ok<Page>(s, d.id, `/rides?cursor=${cursorAt(90)}`))).toEqual([]);

    await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [s.id, await customRole(['rides.view'])]);
    const all = await ok<RidesBody>(s, d.id, '/rides');
    expect([all.current?.id, ids(all)]).toEqual([oldActive, [recent, old]]);
  });

  it('never loses a ride that ends between the two reads', async () => {
    const d = await driver();
    const active = await ride(d.id, 'in_progress');
    const repo = app.get(RidesRepository);
    const real = repo.history.bind(repo);
    const spy = jest.spyOn(repo, 'history').mockImplementationOnce(async (...args) => {
      const rows = await real(...args);
      await sql(`UPDATE rides SET status = 'completed', version = version + 1 WHERE id = $1`, [active]);
      return rows;
    });
    try {
      const body = await ok<RidesBody>(await staffWithPerms('drivers.view', 'rides.view'), d.id, '/rides');
      expect(spy).toHaveBeenCalledTimes(2);
      expect([body.current?.id, ...ids(body)]).toContain(active);
    } finally {
      spy.mockRestore();
    }
  });
});
