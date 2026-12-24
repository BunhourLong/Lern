import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { adminPermissionSchema, type RideStatus } from '@lern/contracts';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { bootApp, signIn, uniquePhone } from './support/actors';
import { holdLock } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// Staff open, list, read and resolve ride disputes (M7.A8a2). Rides are seeded by SQL.
let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const { send, sessionFor, superAdmin, staffWith, customRole, staffWithPerms } = staffHelpers(() => app);

const READ = ['rides.view', 'disputes.view'];
const WRITE = [...READ, 'disputes.resolve'];
const PICKUP = { lat: 11.523456, lng: 104.912345 };
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const UUID = /^[0-9a-f-]{36}$/;
const ITEM_KEYS = [
  'createdAt',
  'description',
  'id',
  'openedByName',
  'resolutionReason',
  'resolvedAt',
  'resolvedByName',
  'rideId',
  'rideStatus',
];
const ALREADY = { statusCode: 409, code: 'DISPUTE_ALREADY_RESOLVED', message: 'Dispute already resolved' };
const TEXT = 'rider says the driver took the long way';

type Dispute = {
  id: string;
  rideId: string;
  rideStatus: string;
  description: string;
  openedByName: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolvedByName: string | null;
  resolutionReason: string | null;
};
type Page = { items: Dispute[]; nextCursor: string | null };

const LIST = '/admin/ride-disputes';
const one = (id: string) => `${LIST}/${id}`;
const get = (s: Staff, url: string) => http().get(url).set('cookie', s.cookie);
const ok = async <T = Dispute>(s: Staff, url: string): Promise<T> => (await get(s, url).expect(HttpStatus.OK)).body as T;
const open = (s: Staff, rideId: string, description = TEXT, key: string = randomUUID()) =>
  send(s, 'post', LIST, { rideId, description }, key);
const resolve = (s: Staff, id: string, body: object = { reason: 'fare checked' }, key?: string) =>
  send(s, 'post', `${one(id)}/resolve`, body, key);
const listed = async (s: Staff, query = '') => (await ok<Page>(s, `${LIST}?limit=100${query}`)).items.map((i) => i.id);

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

type RideSeed = { riderId?: string; driverId?: string | null; status?: RideStatus; age?: string };
async function ride({ riderId, driverId, status = 'completed', age = '0' }: RideSeed = {}): Promise<string> {
  const rider = riderId ?? (await user()).id;
  const assigned = driverId === undefined ? (await driver()).id : driverId;
  const [{ id }] = await sql<{ id: string }[]>(
    `WITH q AS (
       INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency, surge_bp,
                           breakdown, rate_card_id, expires_at)
       VALUES ($1, ST_SetSRID(ST_MakePoint($5, $6), 4326), ST_SetSRID(ST_MakePoint($5, $6), 4326), 'moto', 2345, 456, 8765, 'KHR',
               10000, '{"tripMinor": 8265, "surgeMinor": 0, "bookingFeeMinor": 500}',
               (SELECT id FROM rate_cards WHERE vehicle_type = 'moto' LIMIT 1), now())
       RETURNING id, pickup, dropoff
     )
     INSERT INTO rides (rider_id, driver_id, quote_id, status, version, vehicle_type, pickup, dropoff, fare_minor, currency,
                        commission_bp, commission_minor, created_at, cancel_reason)
     SELECT $1, $2, id, $3, 5, 'moto', pickup, dropoff, 8765, 'KHR', 1500, 1314, now() - $4::interval,
            CASE WHEN $3 = 'cancelled' THEN 'driver_restricted' END FROM q RETURNING id`,
    [rider, assigned, status, age, PICKUP.lng, PICKUP.lat],
  );
  return id;
}

// A staff member of no role: whoever opened a seeded dispute
let seeder: string;
async function dispute(rideId?: string, { at = null as string | null, resolved = false, description = TEXT } = {}): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>(
    `INSERT INTO ride_disputes (ride_id, opened_by, description, created_at, resolved_at, resolved_by, resolution_reason)
     VALUES ($1, $2, $3, coalesce($4::timestamptz, now()), CASE WHEN $5::boolean THEN now() END,
             CASE WHEN $5::boolean THEN $2::uuid END, CASE WHEN $5::boolean THEN 'seeded' END)
     RETURNING id`,
    [rideId ?? (await ride()), seeder, description, at, resolved],
  );
  return id;
}

const row = async (id: string) =>
  (
    await sql<{ resolved_at: Date | null; resolved_by: string | null; resolution_reason: string | null }[]>(
      'SELECT resolved_at, resolved_by, resolution_reason FROM ride_disputes WHERE id = $1',
      [id],
    )
  )[0];
const OPEN = { resolved_at: null, resolved_by: null, resolution_reason: null };
const disputeRows = () => sql<Record<string, unknown>[]>('SELECT * FROM ride_disputes ORDER BY id');
const auditRows = () =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id, action, permission, target_type, target_id, reason, ip, before, after FROM admin_audit_log ORDER BY id`,
  );
const link = async (s: Staff, userId: string): Promise<Staff> => {
  await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, userId]);
  return sessionFor(s.id);
};
const seededRole = async (slug: string) => (await sql<{ id: string }[]>('SELECT id FROM staff_roles WHERE slug = $1', [slug]))[0].id;

beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.init();
  seeder = (await staffWith([])).id;
});
// Each test sees only its own queue
beforeEach(() => sql('DELETE FROM ride_disputes'));
afterEach(() => jest.restoreAllMocks());
afterAll(() => app.close());

describe('access', () => {
  const calls = [
    { name: 'list', needs: READ, status: HttpStatus.OK, run: (s: Staff) => get(s, LIST) },
    { name: 'detail', needs: READ, status: HttpStatus.OK, run: (s: Staff, id: string) => get(s, one(id)) },
    { name: 'open', needs: WRITE, status: HttpStatus.CREATED, run: (s: Staff, _id: string, rideId: string) => open(s, rideId) },
    { name: 'resolve', needs: WRITE, status: HttpStatus.OK, run: (s: Staff, id: string) => resolve(s, id) },
  ];

  it('refuses each route without any one of its permissions, holding all the others', async () => {
    for (const call of calls) {
      const rideId = await ride();
      const id = await dispute(rideId);
      const before = await disputeRows();
      const audited = (await auditRows()).length;
      for (const missing of call.needs) {
        const s = await staffWithPerms(...adminPermissionSchema.options.filter((p) => p !== missing));
        const refused = await call.run(s, id, rideId).expect(HttpStatus.FORBIDDEN);
        expect(refused.text).not.toContain(rideId);
        expect(refused.text).not.toContain(TEXT);
      }
      expect(await disputeRows()).toEqual(before);
      expect((await auditRows()).length).toBe(audited);
      const res = await call.run(await staffWithPerms(...call.needs), id, rideId).expect(call.status);
      expect(res.text).toContain(rideId);
      expect(res.headers['cache-control']).toBe('no-store');
      await sql('DELETE FROM ride_disputes');
    }
  });

  it('lets the seeded auditor read only, and customer service do all four', async () => {
    const rideId = await ride();
    const id = await dispute(rideId);
    const auditor = await staffWith([await seededRole('auditor')]);
    await ok(auditor, LIST);
    await ok(auditor, one(id));
    await open(auditor, rideId).expect(HttpStatus.FORBIDDEN);
    await resolve(auditor, id).expect(HttpStatus.FORBIDDEN);
    expect((await disputeRows()).length).toBe(1);
    expect(await row(id)).toEqual(OPEN);

    const cs = await staffWith([await seededRole('customer_service')]);
    for (const call of calls) await call.run(cs, id, rideId).expect(call.status);
  });

  it('needs a staff session, and the CSRF token to write', async () => {
    const rideId = await ride();
    const id = await dispute(rideId);
    const actor = await signIn(app);
    for (const url of [LIST, one(id)]) {
      await http().get(url).expect(HttpStatus.UNAUTHORIZED);
      await http().get(url).set(actor.auth).expect(HttpStatus.UNAUTHORIZED);
    }
    const s = await staffWithPerms(...WRITE);
    const writes = [
      { url: LIST, body: { rideId, description: TEXT } },
      { url: `${one(id)}/resolve`, body: { reason: 'x' } },
    ];
    for (const { url, body } of writes) {
      const post = () => http().post(url).set('idempotency-key', randomUUID());
      await post().send(body).expect(HttpStatus.UNAUTHORIZED);
      await post().set(actor.auth).send(body).expect(HttpStatus.UNAUTHORIZED);
      await post().set('cookie', s.cookie).send(body).expect(HttpStatus.FORBIDDEN);
    }
    expect((await disputeRows()).length).toBe(1);
    expect(await row(id)).toEqual(OPEN);
  });

  it('stops at the next request once the role is taken away', async () => {
    const rideId = await ride();
    const id = await dispute(rideId);
    const s = await staffWithPerms(...WRITE);
    await ok(s, LIST);
    await ok(s, one(id));
    await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [s.id]);
    for (const call of calls) await call.run(s, id, rideId).expect(HttpStatus.FORBIDDEN);
    expect((await disputeRows()).length).toBe(1);
    expect(await row(id)).toEqual(OPEN);
  });
});

describe('what the answers hold', () => {
  it('gives the same exact fields from open, list, one dispute and resolve, and no person or place', async () => {
    const rider = await user();
    const d = await driver();
    const rideId = await ride({ riderId: rider.id, driverId: d.id, status: 'in_progress' });
    const opener = await staffWith([await customRole(WRITE)], 'Chan Lina');
    const resolver = await staffWith([await customRole(WRITE)], 'Sok Dara');
    const kept = await open(opener, rideId, 'left at the wrong corner').expect(HttpStatus.CREATED);
    const settled = await open(opener, rideId).expect(HttpStatus.CREATED);
    const done = await resolve(resolver, (settled.body as Dispute).id, { reason: 'fare refunded by hand' }).expect(HttpStatus.OK);

    const s = await superAdmin();
    const list = await get(s, LIST).expect(HttpStatus.OK);
    const page = list.body as Page;
    expect(Object.keys(page).sort()).toEqual(['items', 'nextCursor']);
    expect(page.items.map((i) => i.id)).toEqual([(settled.body as Dispute).id, (kept.body as Dispute).id]);
    for (const [i, answer] of [done, kept].entries()) {
      const item = page.items[i];
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
      expect(answer.body).toEqual(item);
      const detail = await get(s, one(item.id)).expect(HttpStatus.OK);
      expect(detail.body).toEqual(item);
      for (const secret of [rider.phone, d.phone, rider.id, d.id, opener.id, resolver.id, s.id, String(PICKUP.lat), String(PICKUP.lng)]) {
        expect(detail.text + list.text + answer.text + settled.text).not.toContain(secret);
      }
    }
    expect(kept.body).toEqual({
      id: expect.stringMatching(UUID) as string,
      rideId,
      rideStatus: 'in_progress',
      description: 'left at the wrong corner',
      openedByName: 'Chan Lina',
      createdAt: expect.stringMatching(ISO) as string,
      resolvedAt: null,
      resolvedByName: null,
      resolutionReason: null,
    });
    expect(done.body).toMatchObject({
      openedByName: 'Chan Lina',
      resolvedAt: expect.stringMatching(ISO) as string,
      resolvedByName: 'Sok Dara',
      resolutionReason: 'fare refunded by hand',
    });
  });
});

describe('disputes staff may not see', () => {
  // Detail, resolve and open all refuse, and nothing changes; returns the two 404 bodies
  const gone = async (s: Staff, id: string, rideId: string) => {
    const before = await disputeRows();
    const detail = await get(s, one(id)).expect(HttpStatus.NOT_FOUND);
    const resolved = await resolve(s, id).expect(HttpStatus.NOT_FOUND);
    const opened = await open(s, rideId).expect(HttpStatus.NOT_FOUND);
    expect(resolved.text).toBe(detail.text);
    expect(await disputeRows()).toEqual(before);
    return { dispute: detail.text, ride: opened.text };
  };

  it("hides the caller's own rides, as rider or driver, super admin included", async () => {
    for (const staff of [await staffWithPerms(...WRITE), await superAdmin()]) {
      await sql('DELETE FROM ride_disputes');
      const me = (await driver()).id;
      const s = await link(staff, me);
      const other = await dispute();
      const rides = [await ride({ riderId: me }), await ride({ driverId: me })];
      const mine = [await dispute(rides[0]), await dispute(rides[1])];
      expect(await listed(s)).toEqual([other]);
      for (const [i, rideId] of rides.entries()) {
        expect(await listed(s, `&rideId=${rideId.toUpperCase()}`)).toEqual([]);
        await gone(s, mine[i].toUpperCase(), rideId.toUpperCase());
      }
    }
  });

  it('works on a ride still searching, for staff with and without a linked account', async () => {
    const unlinked = await staffWithPerms(...WRITE);
    const linked = await link(await staffWithPerms(...WRITE), (await user()).id);
    for (const s of [unlinked, linked]) {
      await sql('DELETE FROM ride_disputes');
      const rideId = await ride({ driverId: null, status: 'searching' });
      const id = ((await open(s, rideId).expect(HttpStatus.CREATED)).body as Dispute).id;
      expect(await listed(s)).toEqual([id]);
      expect(await ok(s, one(id))).toMatchObject({ rideStatus: 'searching' });
      await resolve(s, id).expect(HttpStatus.OK);
    }
  });

  it('keeps customer service to 90 days on all four routes', async () => {
    const s = await staffWith([await seededRole('customer_service')]);
    const young = await ride({ age: '90 days -1 minute' });
    const old = await ride({ age: '90 days 1 minute' });
    const inside = await dispute(young);
    const outside = await dispute(old);
    expect(await listed(s)).toEqual([inside]);
    await ok(s, one(inside));
    await gone(s, outside, old);
    await resolve(s, inside).expect(HttpStatus.OK);
    await open(s, young).expect(HttpStatus.CREATED);

    await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [s.id, await customRole(['rides.view'])]);
    expect(await listed(s)).toEqual(expect.arrayContaining([inside, outside]));
    await ok(s, one(outside));
    await resolve(s, outside).expect(HttpStatus.OK);
    await open(s, old).expect(HttpStatus.CREATED);
  });

  it('answers unknown, own and out-of-window with the same 404 on each route', async () => {
    const me = (await user()).id;
    const s = await link(await staffWith([await seededRole('customer_service')]), me);
    const own = await ride({ riderId: me });
    const old = await ride({ age: '91 days' });
    const bodies = [
      await gone(s, await dispute(own), own),
      await gone(s, await dispute(old), old),
      await gone(s, randomUUID(), randomUUID()),
    ];
    expect(JSON.parse(bodies[0].dispute)).toMatchObject({ message: 'Dispute not found' });
    expect(JSON.parse(bodies[0].ride)).toMatchObject({ message: 'Ride not found' });
    expect(new Set(bodies.map((b) => b.dispute)).size).toBe(1);
    expect(new Set(bodies.map((b) => b.ride)).size).toBe(1);
  });
});

describe('the list', () => {
  // Two rows on the same instant, others a microsecond apart; limit 2 ends the first page between the tied ones
  const TIMES = ['000000', '000001', '000002', '000002', '000003'].map((us) => `2026-03-01T00:00:00.${us}Z`);

  it('pages newest first without a gap or a repeat', async () => {
    const rideId = await ride();
    const rows = [];
    for (const at of TIMES) rows.push({ id: await dispute(rideId, { at, resolved: true }), at });
    const desc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
    rows.sort((a, b) => desc(a.at, b.at) || desc(a.id, b.id));
    const s = await staffWithPerms(...READ);
    const seen: string[] = [];
    let cursor = '';
    for (let pages = 0; pages < 10; pages++) {
      const page: Page = await ok<Page>(s, `${LIST}?limit=2${cursor}`);
      seen.push(...page.items.map((i) => i.id));
      if (page.nextCursor === null) break;
      cursor = `&cursor=${page.nextCursor}`;
    }
    expect(seen).toEqual(rows.map((r) => r.id));
  });

  it('filters by status and ride', async () => {
    const rideId = await ride();
    const unresolved = await dispute(rideId, { at: '2026-03-02T00:00:00Z' });
    const done = await dispute(rideId, { at: '2026-03-01T00:00:00Z', resolved: true });
    const other = await dispute(undefined, { at: '2026-03-03T00:00:00Z' });
    const s = await staffWithPerms(...READ);
    expect(await listed(s)).toEqual([other, unresolved, done]);
    expect(await listed(s, '&status=open')).toEqual([other, unresolved]);
    expect(await listed(s, '&status=resolved')).toEqual([done]);
    expect(await listed(s, `&rideId=${rideId}`)).toEqual([unresolved, done]);
    expect(await listed(s, `&rideId=${rideId.toUpperCase()}&status=open`)).toEqual([unresolved]);
    expect(await listed(s, `&rideId=${randomUUID()}`)).toEqual([]);
  });

  it('refuses a bad query or dispute id with 400', async () => {
    const s = await superAdmin();
    for (const query of ['cursor=nonsense', 'limit=0', 'limit=101', 'status=bad', 'rideId=bad']) {
      await get(s, `${LIST}?${query}`).expect(HttpStatus.BAD_REQUEST);
    }
    for (const id of ['1', 'abc', `${randomUUID()}x`]) {
      await get(s, one(id)).expect(HttpStatus.BAD_REQUEST);
      await resolve(s, id).expect(HttpStatus.BAD_REQUEST);
    }
  });
});

// A trip with something in every table a dispute must leave alone
async function trip(status: RideStatus = 'in_progress') {
  const d = await driver();
  const rideId = await ride({ driverId: d.id, status });
  await sql(`UPDATE drivers SET availability = 'on_trip' WHERE user_id = $1`, [d.id]);
  await sql(`INSERT INTO ride_events (ride_id, seq, status, actor, actor_id) VALUES ($1, 4, 'in_progress', 'driver', $2)`, [rideId, d.id]);
  const untouched = async () => [
    await sql('SELECT * FROM rides WHERE id = $1', [rideId]),
    await sql('SELECT * FROM ride_events WHERE ride_id = $1', [rideId]),
    await sql('SELECT * FROM drivers WHERE user_id = $1', [d.id]),
    await sql('SELECT * FROM driver_ledger_entries ORDER BY id'),
    await sql('SELECT * FROM outbox_events ORDER BY id'),
  ];
  return { rideId, untouched };
}
const audit = (s: Staff, action: string, rideId: string, reason: string | null, after: object) => ({
  staff_user_id: s.id,
  action,
  permission: 'disputes.resolve',
  target_type: 'ride',
  target_id: rideId,
  reason,
  ip: expect.stringContaining('127.0.0.1') as string,
  before: null,
  after,
});

describe('open', () => {
  it('stores it once with one audit line that holds no description, and touches nothing else', async () => {
    const { rideId, untouched } = await trip();
    const s = await staffWith([await customRole(WRITE)], 'Chan Lina');
    const before = await untouched();
    const audited = (await auditRows()).length;

    const res = await open(s, rideId.toUpperCase(), '  took the long way  ').expect(HttpStatus.CREATED);
    const body = res.body as Dispute;
    expect(body).toMatchObject({ rideId, description: 'took the long way', openedByName: 'Chan Lina', resolvedAt: null });
    expect(await ok(s, one(body.id))).toEqual(body);
    expect(await disputeRows()).toEqual([
      {
        id: body.id,
        ride_id: rideId,
        opened_by: s.id,
        description: 'took the long way',
        created_at: new Date(body.createdAt),
        ...OPEN,
      },
    ]);
    const added = (await auditRows()).slice(audited);
    expect(added).toEqual([audit(s, 'ride.dispute_open', rideId, null, { disputeId: body.id })]);
    expect(JSON.stringify(await sql('SELECT * FROM admin_audit_log'))).not.toContain('long way');
    expect(await untouched()).toEqual(before);

    const second = (await open(s, rideId).expect(HttpStatus.CREATED)).body as Dispute;
    expect(second.id).not.toBe(body.id);
    expect((await disputeRows()).length).toBe(2);
  });

  it('works on a cancelled ride', async () => {
    const rideId = await ride({ status: 'cancelled' });
    const res = await open(await staffWithPerms(...WRITE), rideId).expect(HttpStatus.CREATED);
    expect(res.body).toMatchObject({ rideId, rideStatus: 'cancelled' });
  });

  it('refuses a bad body or a missing or malformed key and writes nothing', async () => {
    const rideId = await ride();
    const s = await staffWithPerms(...WRITE);
    const audited = (await auditRows()).length;
    const bad = [
      { rideId },
      { rideId, description: '' },
      { rideId, description: ' \u00a0 ' },
      { rideId, description: 'x'.repeat(1001) },
      { rideId, description: 'a\u0000b' },
      { description: TEXT },
      { rideId: '1', description: TEXT },
    ];
    for (const body of bad) await send(s, 'post', LIST, body, randomUUID()).expect(HttpStatus.BAD_REQUEST);
    await send(s, 'post', LIST, { rideId, description: TEXT }).expect(HttpStatus.BAD_REQUEST);
    await send(s, 'post', LIST, { rideId, description: TEXT }, 'not-a-uuid').expect(HttpStatus.BAD_REQUEST);
    expect(await disputeRows()).toEqual([]);
    expect((await auditRows()).length).toBe(audited);
    await open(s, rideId, 'x'.repeat(1000)).expect(HttpStatus.CREATED);
  });

  it('opens nothing when the audit line cannot be written', async () => {
    const rideId = await ride();
    const append = jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('audit down'));
    await open(await staffWithPerms(...WRITE), rideId).expect(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(append).toHaveBeenCalledTimes(1);
    expect(await disputeRows()).toEqual([]);
  });
});

describe('resolve', () => {
  it('records who, when and why once, and touches nothing else', async () => {
    const { rideId, untouched } = await trip();
    const id = await dispute(rideId);
    const s = await staffWith([await customRole(WRITE)], 'Sok Dara');
    const before = await untouched();
    const audited = (await auditRows()).length;

    const body = (await resolve(s, id, { reason: '  fare was right  ' }).expect(HttpStatus.OK)).body as Dispute;
    expect(body).toEqual({
      id,
      rideId,
      rideStatus: 'in_progress',
      description: TEXT,
      openedByName: 'Staff',
      createdAt: expect.stringMatching(ISO) as string,
      resolvedAt: expect.stringMatching(ISO) as string,
      resolvedByName: 'Sok Dara',
      resolutionReason: 'fare was right',
    });
    expect(await ok(s, one(id))).toEqual(body);
    const stored = await row(id);
    expect([stored.resolved_by, stored.resolution_reason]).toEqual([s.id, 'fare was right']);
    expect(stored.resolved_at?.toISOString()).toBe(body.resolvedAt);
    expect((await auditRows()).slice(audited)).toEqual([audit(s, 'ride.dispute_resolve', rideId, 'fare was right', { disputeId: id })]);
    expect(await untouched()).toEqual(before);

    const again = await resolve(await superAdmin(), id, { reason: 'second opinion' }).expect(HttpStatus.CONFLICT);
    expect(again.body).toEqual(ALREADY);
    expect(await row(id)).toEqual(stored);
    expect((await auditRows()).length).toBe(audited + 1);
  });

  it('lets the opener resolve their own dispute', async () => {
    const s = await staffWithPerms(...WRITE);
    const id = ((await open(s, await ride()).expect(HttpStatus.CREATED)).body as Dispute).id;
    await resolve(s, id).expect(HttpStatus.OK);
    expect((await row(id)).resolved_by).toBe(s.id);
  });

  it('refuses a missing, blank, too long or NUL reason and writes nothing', async () => {
    const id = await dispute();
    const s = await staffWithPerms(...WRITE);
    const audited = (await auditRows()).length;
    for (const body of [{}, { reason: '' }, { reason: ' \u00a0 ' }, { reason: 'x'.repeat(1001) }, { reason: 'a\u0000b' }]) {
      await resolve(s, id, body).expect(HttpStatus.BAD_REQUEST);
    }
    expect(await row(id)).toEqual(OPEN);
    expect((await auditRows()).length).toBe(audited);
    await resolve(s, id, { reason: 'x'.repeat(1000) }).expect(HttpStatus.OK);
  });

  it('leaves the dispute open when the audit line cannot be written', async () => {
    const id = await dispute();
    const append = jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('audit down'));
    await resolve(await staffWithPerms(...WRITE), id).expect(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(append).toHaveBeenCalledTimes(1);
    expect(await row(id)).toEqual(OPEN);
  });
});

describe('races', () => {
  it('lets exactly one of two staff resolving at once win', async () => {
    const names = ['Winner A', 'Winner B'];
    const role = await customRole(WRITE);
    const staff = [await staffWith([role], names[0]), await staffWith([role], names[1])];
    for (let round = 0; round < 5; round++) {
      const id = await dispute();
      const audited = (await auditRows()).length;
      await using gate = await holdLock(db(), 'SELECT 1 FROM ride_disputes WHERE id = $1 FOR UPDATE', [id]);
      // Building the request doesn't send it; then() does
      const racing = staff.map((s, i) => resolve(s, id, { reason: names[i] }).then((r) => r));
      await gate.arrived(2);
      await gate.release();
      const results = await Promise.all(racing);
      expect(results.map((r) => r.status).sort()).toEqual([HttpStatus.OK, HttpStatus.CONFLICT]);
      const win = results.findIndex((r) => r.status === Number(HttpStatus.OK));
      expect(results[1 - win].body).toEqual(ALREADY);
      expect(results[win].body).toMatchObject({ resolvedByName: names[win], resolutionReason: names[win] });
      expect(await row(id)).toMatchObject({ resolved_by: staff[win].id, resolution_reason: names[win] });
      expect((await auditRows()).slice(audited)).toEqual([expect.objectContaining({ staff_user_id: staff[win].id, reason: names[win] })]);
    }
  });

  it('opens one dispute for two parallel requests with one key', async () => {
    const rideId = await ride();
    const s = await staffWithPerms(...WRITE);
    const audited = (await auditRows()).length;
    const key = randomUUID();
    // Holding the staff row keeps the first inside its transaction while the second reaches the key
    await using gate = await holdLock(db(), 'SELECT 1 FROM staff_users WHERE id = $1 FOR UPDATE', [s.id]);
    const racing = [0, 1].map(() => open(s, rideId, TEXT, key).then((r) => r));
    await gate.arrived(2);
    await gate.release();
    const results = await Promise.all(racing);
    expect(results.map((r) => r.status)).toEqual([HttpStatus.CREATED, HttpStatus.CREATED]);
    expect(results[1].body).toEqual(results[0].body);
    expect((await disputeRows()).length).toBe(1);
    expect((await auditRows()).length).toBe(audited + 1);
  });
});

describe('a change while the write waits', () => {
  type Run = (q: string, p: unknown[]) => Promise<unknown>;
  const writes = [
    { run: (s: Staff, rideId: string) => open(s, rideId) },
    { run: (s: Staff, _rideId: string, id: string) => resolve(s, id) },
  ];

  // Each write waits for the staff row, so the change commits before its transaction reads the actor
  async function refused(s: Staff, rideId: string, change: (run: Run) => Promise<unknown>, undo: () => Promise<unknown>) {
    const answers = [];
    for (const write of writes) {
      const id = await dispute(rideId);
      const before = await disputeRows();
      const audited = (await auditRows()).length;
      {
        await using gate = await holdLock(db(), 'SELECT 1 FROM staff_users WHERE id = $1 FOR UPDATE', [s.id]);
        const waiting = write.run(s, rideId, id).then((r) => r);
        await gate.arrived(1);
        await change((q, p) => gate.manager.query(q, p));
        await gate.release();
        const res = await waiting;
        answers.push(`${res.status} ${(res.body as { message: string }).message}`);
      }
      expect(await disputeRows()).toEqual(before);
      expect((await auditRows()).length).toBe(audited);
      await undo();
    }
    return answers;
  }

  const unassign = (s: Staff, roleId: string) => (run: Run) =>
    run('DELETE FROM staff_role_assignments WHERE staff_user_id = $1 AND role_id = $2', [s.id, roleId]);
  const assign = (s: Staff, roleId: string) => () =>
    sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [s.id, roleId]);

  it('checks every permission again', async () => {
    const roles = [];
    for (const p of WRITE) roles.push(await customRole([p]));
    const s = await staffWith(roles);
    const rideId = await ride();
    for (const roleId of roles) {
      expect(await refused(s, rideId, unassign(s, roleId), assign(s, roleId))).toEqual(['403 Forbidden', '403 Forbidden']);
    }
  });

  it('checks the linked account again', async () => {
    const rider = (await user()).id;
    const s = await staffWithPerms(...WRITE);
    const answers = await refused(
      s,
      await ride({ riderId: rider }),
      (run) => run('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, rider]),
      () => sql('UPDATE staff_users SET linked_user_id = NULL WHERE id = $1', [s.id]),
    );
    expect(answers).toEqual(['404 Ride not found', '404 Dispute not found']);
  });

  it('checks the window again', async () => {
    const wide = await customRole(['rides.view']);
    const s = await staffWith([await seededRole('customer_service'), wide]);
    const answers = await refused(s, await ride({ age: '91 days' }), unassign(s, wide), assign(s, wide));
    expect(answers).toEqual(['404 Ride not found', '404 Dispute not found']);
  });
});

describe('idempotency', () => {
  const writes = [
    {
      name: 'open',
      status: HttpStatus.CREATED,
      run: (s: Staff, rideId: string, _id: string, key: string) => open(s, rideId, TEXT, key),
      other: (s: Staff, rideId: string, _id: string, key: string) => open(s, rideId, 'something else', key),
    },
    {
      name: 'resolve',
      status: HttpStatus.OK,
      run: (s: Staff, _rideId: string, id: string, key: string) => resolve(s, id, { reason: 'done' }, key),
      other: (s: Staff, _rideId: string, id: string, key: string) => resolve(s, id, { reason: 'other' }, key),
    },
  ];

  it.each(writes)('replays one $name, and refuses the key for another body', async (write) => {
    const rideId = await ride();
    const id = await dispute(rideId);
    const s = await staffWithPerms(...WRITE);
    const audited = (await auditRows()).length;
    const key = randomUUID();
    const first = await write.run(s, rideId, id, key).expect(write.status);
    const after = await disputeRows();
    const replay = await write.run(s, rideId, id, key).expect(write.status);
    expect(replay.body).toEqual(first.body);
    await write.other(s, rideId, id, key).expect(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(await disputeRows()).toEqual(after);
    expect((await auditRows()).length).toBe(audited + 1);
  });

  it.each(writes)('does not replay the $name to a caller who may no longer see the ride or its disputes, or resolve', async (write) => {
    const rider = (await user()).id;
    const rideId = await ride({ riderId: rider });
    const id = await dispute(rideId);
    const viewRole = await customRole(['disputes.view']);
    const resolveRole = await customRole(['disputes.resolve']);
    const s = await staffWith([await customRole(['rides.view']), viewRole, resolveRole]);
    const key = randomUUID();
    await write.run(s, rideId, id, key).expect(write.status);
    await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, rider]);
    const hidden = await write.run(s, rideId, id, key).expect(HttpStatus.NOT_FOUND);
    expect(hidden.text).not.toContain(TEXT);
    expect(hidden.text).not.toContain(rideId);
    await sql('UPDATE staff_users SET linked_user_id = NULL WHERE id = $1', [s.id]);
    // rides.view stays, so only the route's guard can refuse: a replay never reaches the transaction
    for (const roleId of [viewRole, resolveRole]) {
      await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1 AND role_id = $2', [s.id, roleId]);
      const refused = await write.run(s, rideId, id, key).expect(HttpStatus.FORBIDDEN);
      expect(refused.text).not.toContain(TEXT);
      await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [s.id, roleId]);
    }
    await write.run(s, rideId, id, key).expect(write.status);
  });
});
