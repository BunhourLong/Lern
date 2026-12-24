import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { adminPermissionSchema, type RideActor, type RideStatus } from '@lern/contracts';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { bootApp, signIn, uniquePhone } from './support/actors';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// Staff read a rider's rides and ratings, one ride and its trip points (M7.A7a2). Data is seeded by SQL.
let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const sql = <T = unknown>(query: string, params: unknown[] = []) => app.get(DataSource).query<T>(query, params);
const { sessionFor, superAdmin, staffWith, customRole, staffWithPerms } = staffHelpers(() => app);

type Route = 'rides' | 'ratings' | 'detail' | 'points';
const NEEDS: Record<Route, string[]> = {
  rides: ['users.view', 'rides.view'],
  ratings: ['users.view'],
  detail: ['rides.view'],
  points: ['rides.view', 'rides.trip_points.view'],
};
const ROUTES = Object.keys(NEEDS) as Route[];
const ALL = ['users.view', 'rides.view', 'rides.trip_points.view'];

const PICKUP = { lat: 11.523456, lng: 104.912345 };
const DROPOFF = { lat: 11.545678, lng: 104.834567 };
const COORDINATES = ['104.912345', '11.523456', '104.834567', '11.545678', '104.876543', '11.567891'];
const FARE = 8765;
const COMMISSION = 1314;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const khr = (amountMinor: number) => ({ amountMinor, currency: 'KHR' });

type Page = { items: Record<string, unknown>[]; nextCursor: string | null };
type RidesBody = Page & { current: { id: string } | null };
type RatingsBody = Page & { count: number; average: number | null };
type Point = { lat: number; lng: number; recordedAt: string };
type PointsBody = { pickup: unknown; dropoff: unknown; points: Point[]; truncated: boolean };

const path = (route: Route, ids: { rider: string; ride: string }) =>
  ({
    rides: `/admin/users/${ids.rider}/rides`,
    ratings: `/admin/users/${ids.rider}/ratings`,
    detail: `/admin/rides/${ids.ride}`,
    points: `/admin/rides/${ids.ride}/trip-points`,
  })[route];
const get = (s: Staff, url: string) => http().get(url).set('cookie', s.cookie);
const ok = async <T = Record<string, unknown>>(s: Staff, url: string): Promise<T> => (await get(s, url).expect(HttpStatus.OK)).body as T;

async function user(): Promise<{ id: string; phone: string }> {
  const phone = await uniquePhone(app);
  const [{ id }] = await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [phone]);
  return { id, phone };
}
async function driver(): Promise<{ id: string; phone: string }> {
  const u = await user();
  await sql(`INSERT INTO drivers (user_id, vehicle_type, plate, verification) VALUES ($1, 'moto', 'PP 9Z-7777', 'verified')`, [u.id]);
  return u;
}

type RideSeed = { riderId?: string; driverId?: string | null; status?: RideStatus; at?: string; age?: string; reason?: string };

// One ride with its quote; `at` is an exact instant, otherwise `age` counts back on the DB clock
async function ride({ riderId, driverId, status = 'completed', at, age = '0', reason }: RideSeed = {}): Promise<string> {
  const rider = riderId ?? (await user()).id;
  const assigned = driverId === undefined ? (await driver()).id : driverId;
  const [{ id }] = await sql<{ id: string }[]>(
    `WITH q AS (
       INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency, surge_bp,
                           breakdown, rate_card_id, expires_at)
       VALUES ($1, ST_SetSRID(ST_MakePoint($7, $8), 4326), ST_SetSRID(ST_MakePoint($9, $10), 4326), 'moto', 2345, 456, $11, 'KHR',
               12500, '{"tripMinor": 6612, "surgeMinor": 1653, "bookingFeeMinor": 500}',
               (SELECT id FROM rate_cards WHERE vehicle_type = 'moto' LIMIT 1), now())
       RETURNING id, pickup, dropoff
     )
     INSERT INTO rides (rider_id, driver_id, quote_id, status, version, vehicle_type, pickup, dropoff, fare_minor, currency,
                        commission_bp, commission_minor, cancel_reason, created_at)
     SELECT $1, $2, id, $3::text, 5, 'moto', pickup, dropoff, $11, 'KHR', 1500, $12,
            CASE WHEN $3::text = 'cancelled' THEN coalesce($4, 'changed_mind') END,
            coalesce($5::timestamptz, now() - $6::interval)
     FROM q RETURNING id`,
    [rider, assigned, status, reason ?? null, at ?? null, age, PICKUP.lng, PICKUP.lat, DROPOFF.lng, DROPOFF.lat, FARE, COMMISSION],
  );
  return id;
}

async function event(rideId: string, seq: number, status: RideStatus, actor: RideActor, actorId: string | null, at: string) {
  await sql('INSERT INTO ride_events (ride_id, seq, status, actor, actor_id, staff_actor_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
    rideId,
    seq,
    status,
    actor,
    actor === 'admin' ? null : actorId,
    actor === 'admin' ? actorId : null,
    at,
  ]);
}

async function rating(rideId: string, from: string, to: string, stars: number, comment: string | null = null, at: string | null = null) {
  await sql(
    `INSERT INTO ratings (ride_id, from_user, to_user, stars, comment, created_at)
     VALUES ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()))`,
    [rideId, from, to, stars, comment, at],
  );
}
// A finished ride on which the driver rated the rider
async function ratedRide(riderId: string, stars: number, comment: string | null = null, at: string | null = null, age = '0'): Promise<string> {
  const d = await driver();
  const id = await ride({ riderId, driverId: d.id, age });
  await rating(id, d.id, riderId, stars, comment, at);
  return id;
}

async function point(rideId: string, lat: number, lng: number, at: string) {
  await sql('INSERT INTO trip_points (ride_id, position, recorded_at) VALUES ($1, ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography, $4)', [
    rideId,
    lat,
    lng,
    at,
  ]);
}

const link = async (s: Staff, userId: string): Promise<Staff> => {
  await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, userId]);
  return sessionFor(s.id);
};
const auditRows = () =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id, action, permission, target_type, target_id, reason, ip, before, after FROM admin_audit_log ORDER BY id`,
  );

// A rider with something behind every route: a finished ride with a rating, and a ride staff cancelled, with points
async function seeded() {
  const rider = await user();
  const d = await driver();
  const canceller = await superAdmin();
  await ratedRide(rider.id, 4, 'seeded-comment-xyz', null, '1 day');
  const id = await ride({ riderId: rider.id, driverId: d.id, status: 'cancelled', reason: 'driver_restricted' });
  await event(id, 1, 'searching', 'rider', rider.id, '2026-05-01T00:00:00.000Z');
  await event(id, 2, 'cancelled', 'admin', canceller.id, '2026-05-01T00:01:00.000Z');
  await point(id, 11.567891, 104.876543, '2026-05-01T00:00:30Z');
  const current = await ride({ riderId: rider.id, driverId: null, status: 'searching' });
  return { rider, d, canceller, current, ids: { rider: rider.id, ride: id } };
}

beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.init();
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => app.close());

describe('access', () => {
  it('refuses each route without any one of its permissions, holding all the others', async () => {
    const { ids, rider } = await seeded();
    for (const route of ROUTES) {
      for (const missing of NEEDS[route]) {
        const s = await staffWithPerms(...adminPermissionSchema.options.filter((p) => p !== missing));
        const refused = await get(s, path(route, ids)).expect(HttpStatus.FORBIDDEN);
        for (const value of [...COORDINATES, String(FARE), 'seeded-comment-xyz', rider.phone, 'cancelled']) {
          expect(refused.text).not.toContain(value);
        }
      }
      const res = await get(await staffWithPerms(...NEEDS[route]), path(route, ids)).expect(HttpStatus.OK);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('needs a staff session: no cookie and app tokens are 401', async () => {
    const { ids } = await seeded();
    const actor = await signIn(app);
    for (const route of ROUTES) {
      await http().get(path(route, ids)).expect(HttpStatus.UNAUTHORIZED);
      await http().get(path(route, ids)).set(actor.auth).expect(HttpStatus.UNAUTHORIZED);
    }
  });

  it('stops at the next request once the role is taken away', async () => {
    const { ids } = await seeded();
    const s = await staffWithPerms(...ALL);
    for (const route of ROUTES) await ok(s, path(route, ids));
    await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [s.id]);
    for (const route of ROUTES) await get(s, path(route, ids)).expect(HttpStatus.FORBIDDEN);
  });
});

describe('what the answers hold', () => {
  it('keeps coordinates to the trip points, and phones, commission and staff ids out of every body', async () => {
    const { ids, rider, d, canceller, current } = await seeded();
    const s = await superAdmin();
    const texts = [];
    for (const route of ROUTES) texts.push((await get(s, path(route, ids)).expect(HttpStatus.OK)).text);
    for (const [i, text] of texts.entries()) {
      // The commission as a JSON number: its bare digits could turn up inside a random uuid
      for (const secret of [rider.phone, d.phone, `:${COMMISSION}`, canceller.id, s.id, 'commission', 'staff']) {
        expect(text).not.toContain(secret);
      }
      if (ROUTES[i] !== 'points') for (const value of COORDINATES) expect(text).not.toContain(value);
    }

    const [rides, ratings, detail, points] = texts.map((t) => JSON.parse(t) as unknown) as [RidesBody, RatingsBody, Record<string, unknown>, PointsBody];
    const keys = (o: unknown) => Object.keys(o as object).sort();
    const rideKeys = ['createdAt', 'fare', 'id', 'status', 'vehicleType'];
    expect(keys(rides)).toEqual(['current', 'items', 'nextCursor']);
    expect(keys(rides.current)).toEqual(rideKeys);
    expect(rides.current?.id).toBe(current);
    expect(keys(rides.items[0])).toEqual(rideKeys);
    expect(keys(ratings)).toEqual(['average', 'count', 'items', 'nextCursor']);
    expect(keys(ratings.items[0])).toEqual(['comment', 'createdAt', 'stars']);
    expect(keys(detail)).toEqual([
      'cancelReason',
      'createdAt',
      'distanceM',
      'driverId',
      'durationS',
      'fare',
      'id',
      'lines',
      'riderId',
      'status',
      'surgeBp',
      'timeline',
      'vehicleType',
    ]);
    expect(keys(detail.fare)).toEqual(['amountMinor', 'currency']);
    expect(keys(detail.lines)).toEqual(['bookingFee', 'surge', 'trip']);
    for (const line of Object.values(detail.lines as object)) expect(keys(line)).toEqual(['amountMinor', 'currency']);
    for (const e of detail.timeline as object[]) expect(keys(e)).toEqual(['actor', 'at', 'seq', 'status']);
    expect(keys(points)).toEqual(['dropoff', 'pickup', 'points', 'truncated']);
    expect(keys(points.pickup)).toEqual(['lat', 'lng']);
    expect(keys(points.dropoff)).toEqual(['lat', 'lng']);
    expect(keys(points.points[0])).toEqual(['lat', 'lng', 'recordedAt']);

    expect(detail).toMatchObject({
      id: ids.ride,
      status: 'cancelled',
      vehicleType: 'moto',
      fare: khr(FARE),
      createdAt: expect.stringMatching(ISO) as string,
      distanceM: 2345,
      durationS: 456,
      surgeBp: 12500,
      lines: { trip: khr(6612), surge: khr(1653), bookingFee: khr(500) },
      riderId: rider.id,
      driverId: d.id,
      cancelReason: 'driver_restricted',
    });
    expect(points).toEqual({
      pickup: PICKUP,
      dropoff: DROPOFF,
      points: [{ lat: 11.567891, lng: 104.876543, recordedAt: '2026-05-01T00:00:30.000Z' }],
      truncated: false,
    });
  });

  it("lists a ride's own events in seq order, a staff cancel as admin", async () => {
    const rider = await user();
    const d = await driver();
    const staff = await superAdmin();
    const id = await ride({ riderId: rider.id, driverId: d.id, status: 'cancelled', reason: 'driver_restricted' });
    const other = await ride();
    await event(id, 3, 'cancelled', 'admin', staff.id, '2026-05-01T00:02:00.123Z');
    await event(id, 1, 'searching', 'rider', rider.id, '2026-05-01T00:00:00.000Z');
    await event(other, 2, 'no_driver_found', 'system', null, '2026-05-01T00:01:30.000Z');
    await event(id, 2, 'driver_assigned', 'driver', d.id, '2026-05-01T00:01:00.000Z');
    const body = await ok(await staffWithPerms('rides.view'), `/admin/rides/${id}`);
    expect(body.timeline).toEqual([
      { seq: 1, status: 'searching', actor: 'rider', at: '2026-05-01T00:00:00.000Z' },
      { seq: 2, status: 'driver_assigned', actor: 'driver', at: '2026-05-01T00:01:00.000Z' },
      { seq: 3, status: 'cancelled', actor: 'admin', at: '2026-05-01T00:02:00.123Z' },
    ]);
  });

  it('shows a ride still searching to staff with and without a linked account', async () => {
    const id = await ride({ driverId: null, status: 'searching' });
    const unlinked = await staffWithPerms(...ALL);
    const linked = await link(await staffWithPerms(...ALL), (await user()).id);
    for (const s of [unlinked, linked]) {
      expect(await ok(s, `/admin/rides/${id}`)).toMatchObject({ driverId: null, cancelReason: null, timeline: [] });
      expect(await ok(s, `/admin/rides/${id}/trip-points`)).toEqual({ pickup: PICKUP, dropoff: DROPOFF, points: [], truncated: false });
    }
  });
});

describe('the ride window', () => {
  const INSIDE = '90 days -1 minute';
  const OUTSIDE = '90 days 1 minute';

  it('keeps customer service to 90 days on the list, the current ride, one ride and its points', async () => {
    const rider = (await user()).id;
    const inside = await ride({ riderId: rider, age: INSIDE });
    const outside = await ride({ riderId: rider, age: OUTSIDE });
    const currentIn = await ride({ riderId: rider, status: 'in_progress', age: INSIDE });
    const other = (await user()).id;
    const currentOut = await ride({ riderId: other, status: 'in_progress', age: OUTSIDE });
    const [{ id: cs }] = await sql<{ id: string }[]>(`SELECT id FROM staff_roles WHERE slug = 'customer_service'`);
    const s = await staffWith([cs, await customRole(['rides.trip_points.view'])]);
    const list = async (userId: string) => {
      const body = await ok<RidesBody>(s, `/admin/users/${userId}/rides`);
      return [body.current?.id ?? null, body.items.map((i) => i.id)];
    };
    const byId = async (status: HttpStatus, ...rideIds: string[]) => {
      for (const id of rideIds) {
        await get(s, `/admin/rides/${id}`).expect(status);
        await get(s, `/admin/rides/${id}/trip-points`).expect(status);
      }
    };

    expect(await list(rider)).toEqual([currentIn, [inside]]);
    expect(await list(other)).toEqual([null, []]);
    await byId(HttpStatus.OK, inside, currentIn);
    await byId(HttpStatus.NOT_FOUND, outside, currentOut);

    await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [s.id, await customRole(['rides.view'])]);
    expect(await list(rider)).toEqual([currentIn, [inside, outside]]);
    expect(await list(other)).toEqual([currentOut, []]);
    await byId(HttpStatus.OK, inside, currentIn, outside, currentOut);
  });
});

describe('rides staff may not open', () => {
  it('answers unknown, out-of-window and own rides with the same 404, and a malformed id with 400', async () => {
    const [{ id: cs }] = await sql<{ id: string }[]>(`SELECT id FROM staff_roles WHERE slug = 'customer_service'`);
    const me = (await user()).id;
    const s = await link(await staffWith([cs, await customRole(['rides.trip_points.view'])]), me);
    const old = await ride({ age: '91 days' });
    const own = await ride({ riderId: me });
    for (const suffix of ['', '/trip-points']) {
      const bodies = [];
      for (const id of [randomUUID(), old, own]) bodies.push((await get(s, `/admin/rides/${id}${suffix}`).expect(HttpStatus.NOT_FOUND)).text);
      expect(JSON.parse(bodies[0])).toMatchObject({ message: 'Ride not found' });
      expect(new Set(bodies).size).toBe(1);
      await get(s, `/admin/rides/not-a-uuid${suffix}`).expect(HttpStatus.BAD_REQUEST);
    }
    for (const suffix of ['/rides', '/ratings']) await get(s, `/admin/users/not-a-uuid${suffix}`).expect(HttpStatus.BAD_REQUEST);
  });

  it('refuses staff their own rides and lists, as rider or driver, super admin included', async () => {
    for (const staff of [await staffWithPerms(...ALL), await superAdmin()]) {
      const me = (await driver()).id;
      const s = await link(staff, me);
      const other = await ride();
      const mine = [await ride({ riderId: me }), await ride({ driverId: me })];
      for (const id of [...mine, ...mine.map((m) => m.toUpperCase())]) {
        await get(s, `/admin/rides/${id}`).expect(HttpStatus.NOT_FOUND);
        await get(s, `/admin/rides/${id}/trip-points`).expect(HttpStatus.NOT_FOUND);
      }
      await ok(s, `/admin/rides/${other.toUpperCase()}`);
      await ok(s, `/admin/rides/${other}/trip-points`);
      for (const suffix of ['/rides', '/ratings']) {
        await get(s, `/admin/users/${me}${suffix}`).expect(HttpStatus.FORBIDDEN);
        await get(s, `/admin/users/${me.toUpperCase()}${suffix}`).expect(HttpStatus.FORBIDDEN);
      }
    }
  });
});

// Two rows on the same instant, others a microsecond apart
const TIMES = ['000000', '000001', '000001', '000002', '000003'].map((us) => `2026-03-01T00:00:00.${us}Z`);
const newestFirst = (rows: { id: string; at: string }[]) =>
  [...rows].sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1)).map((r) => r.id);
// Limit 3 ends the first page between the two tied rows, so only the id tie-break reaches the second one
async function walk(s: Staff, url: string, idOf: 'id' | 'comment'): Promise<unknown[]> {
  const seen: unknown[] = [];
  let cursor = '';
  // Bounded: a cursor that stops advancing fails the comparison instead of looping
  for (let pages = 0; pages < 10; pages++) {
    const page = await ok<Page>(s, `${url}?limit=3${cursor}`);
    seen.push(...page.items.map((i) => i[idOf]));
    if (page.nextCursor === null) break;
    cursor = `&cursor=${page.nextCursor}`;
  }
  return seen;
}

describe("a rider's lists", () => {
  it('holds only rides taken and ratings received as the rider', async () => {
    const s = await staffWithPerms('users.view', 'rides.view');
    const person = (await driver()).id;
    const url = `/admin/users/${person}`;
    expect(await ok(s, `${url}/ratings`)).toEqual({ count: 0, average: null, items: [], nextCursor: null });
    expect(await ok(s, `${url}/rides`)).toEqual({ current: null, items: [], nextCursor: null });

    const taken = [];
    for (const [i, stars] of [5, 4, 4].entries()) taken.push(await ratedRide(person, stars, null, null, `${3 - i} days`));
    // As the driver: rated by the rider, on a finished ride and on the current one
    const passenger = (await user()).id;
    await rating(await ride({ riderId: passenger, driverId: person }), passenger, person, 1, 'as a driver');
    await ride({ driverId: person, status: 'in_progress' });
    // And one the person gave, on their own ride
    const d = (await driver()).id;
    const given = await ride({ riderId: person, driverId: d, age: '4 days' });
    await rating(given, person, d, 1, 'given by the rider');

    const rides = await ok<RidesBody>(s, `${url}/rides`);
    expect([rides.current, rides.items.map((i) => i.id)]).toEqual([null, [...taken.reverse(), given]]);
    const ratings = await ok<RatingsBody>(s, `${url}/ratings`);
    expect([ratings.count, ratings.average, ratings.items.length]).toEqual([3, 4.33, 3]);
    // The summary covers every rating, not the page
    expect(await ok(s, `${url}/ratings?limit=1`)).toMatchObject({ count: 3, average: 4.33 });
  });

  it('walks rides and ratings without a gap or a repeat', async () => {
    const s = await staffWithPerms('users.view', 'rides.view');
    const person = (await user()).id;
    const rides = [];
    const ratings = [];
    for (const at of TIMES) {
      rides.push({ id: await ride({ riderId: person, status: 'cancelled', at }), at });
      // Rated rides are dated elsewhere in the ride list, and carry their own id as the comment
      const d = (await driver()).id;
      const id = await ride({ riderId: person, driverId: d, at: '2025-01-01T00:00:00Z' });
      await rating(id, d, person, 5, id, at);
      ratings.push({ id, at });
    }
    expect(await walk(s, `/admin/users/${person}/ratings`, 'comment')).toEqual(newestFirst(ratings));
    const older = newestFirst(ratings.map((r) => ({ id: r.id, at: '2025' })));
    expect(await walk(s, `/admin/users/${person}/rides`, 'id')).toEqual([...newestFirst(rides), ...older]);
  });

  it('refuses a bad cursor and a limit outside 1..100, and answers an unknown user with 404', async () => {
    const s = await superAdmin();
    const { id } = await user();
    for (const suffix of ['/rides', '/ratings']) {
      for (const query of ['cursor=nonsense', 'limit=0', 'limit=101']) {
        await get(s, `/admin/users/${id}${suffix}?${query}`).expect(HttpStatus.BAD_REQUEST);
      }
      const res = await get(s, `/admin/users/${randomUUID()}${suffix}`).expect(HttpStatus.NOT_FOUND);
      expect(res.body).toMatchObject({ message: 'User not found' });
    }
  });
});

describe('trip points', () => {
  it('gives one ride its own points, oldest first', async () => {
    const id = await ride({ status: 'in_progress' });
    const other = await ride();
    await point(id, 11.52, 104.92, '2026-05-01T00:00:20Z');
    await point(id, 11.5, 104.9, '2026-05-01T00:00:00.5Z');
    await point(other, 11.6, 104.95, '2026-05-01T00:00:05Z');
    await point(id, 11.51, 104.91, '2026-05-01T00:00:10Z');
    const body = await ok<PointsBody>(await staffWithPerms(...NEEDS.points), `/admin/rides/${id}/trip-points`);
    expect(body.points).toEqual([
      { lat: 11.5, lng: 104.9, recordedAt: '2026-05-01T00:00:00.500Z' },
      { lat: 11.51, lng: 104.91, recordedAt: '2026-05-01T00:00:10.000Z' },
      { lat: 11.52, lng: 104.92, recordedAt: '2026-05-01T00:00:20.000Z' },
    ]);
  });

  it('stops at the oldest 2000 and says so', async () => {
    const id = await ride();
    const add = (from: number, to: number) =>
      sql(
        `INSERT INTO trip_points (ride_id, position, recorded_at)
         SELECT $1, ST_SetSRID(ST_MakePoint(104.9, 11.5), 4326)::geography, '2026-05-01T00:00:00Z'::timestamptz + i * interval '10 seconds'
         FROM generate_series($2::int, $3::int) i`,
        [id, from, to],
      );
    const s = await staffWithPerms(...NEEDS.points);
    const read = async () => {
      const { points, truncated } = await ok<PointsBody>(s, `/admin/rides/${id}/trip-points`);
      return [points.length, points[0].recordedAt, points.at(-1)?.recordedAt, truncated];
    };
    await add(0, 1999);
    expect(await read()).toEqual([2000, '2026-05-01T00:00:00.000Z', '2026-05-01T05:33:10.000Z', false]);
    await add(2000, 2000);
    expect(await read()).toEqual([2000, '2026-05-01T00:00:00.000Z', '2026-05-01T05:33:10.000Z', true]);
  });
});

describe('audit', () => {
  it('writes one line, without coordinates, for each trip points answer and nothing else', async () => {
    const { ids } = await seeded();
    const s = await staffWithPerms(...ALL);
    const before = (await auditRows()).length;
    for (const route of ['rides', 'ratings', 'detail'] as const) await ok(s, path(route, ids));
    await get(s, `/admin/rides/${randomUUID()}/trip-points`).expect(HttpStatus.NOT_FOUND);
    await get(s, '/admin/rides/not-a-uuid/trip-points').expect(HttpStatus.BAD_REQUEST);
    await get(await staffWithPerms('rides.view'), path('points', ids)).expect(HttpStatus.FORBIDDEN);
    await http().get(path('points', ids)).expect(HttpStatus.UNAUTHORIZED);
    expect((await auditRows()).length).toBe(before);

    await ok(s, path('points', { ...ids, ride: ids.ride.toUpperCase() }));
    await ok(s, path('points', ids));
    const rows = (await auditRows()).slice(before);
    const line = {
      staff_user_id: s.id,
      action: 'ride.trip_points_view',
      permission: 'rides.trip_points.view',
      target_type: 'ride',
      target_id: ids.ride,
      reason: null,
      ip: expect.stringContaining('127.0.0.1') as string,
      before: null,
      after: null,
    };
    expect(rows).toEqual([line, line]);
    for (const value of COORDINATES) expect(JSON.stringify(rows)).not.toContain(value);
  });

  it('returns no coordinates when the line cannot be written', async () => {
    const { ids } = await seeded();
    const append = jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('audit down'));
    const res = await get(await staffWithPerms(...NEEDS.points), path('points', ids)).expect(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(append).toHaveBeenCalledTimes(1);
    for (const value of COORDINATES) expect(res.text).not.toContain(value);
  });
});
