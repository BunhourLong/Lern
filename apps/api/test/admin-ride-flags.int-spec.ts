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

// Staff list, open and resolve stuck-trip flags (M7.A8a1). Rides and flags are seeded by SQL.
let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const { send, sessionFor, superAdmin, staffWith, customRole, staffWithPerms } = staffHelpers(() => app);

const PERMS = ['rides.view', 'rides.flags.resolve'];
const PICKUP = { lat: 11.523456, lng: 104.912345 };
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const ITEM_KEYS = ['createdAt', 'id', 'reason', 'resolutionReason', 'resolvedAt', 'resolvedByName', 'rideId', 'rideStatus'];
const ALREADY = { statusCode: 409, code: 'FLAG_ALREADY_RESOLVED', message: 'Flag already resolved' };

type Flag = {
  id: string;
  rideId: string;
  rideStatus: string;
  reason: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedByName: string | null;
  resolutionReason: string | null;
};
type Page = { items: Flag[]; nextCursor: string | null };

const LIST = '/admin/ride-flags';
const one = (id: string) => `${LIST}/${id}`;
const get = (s: Staff, url: string) => http().get(url).set('cookie', s.cookie);
const ok = async <T = Flag>(s: Staff, url: string): Promise<T> => (await get(s, url).expect(HttpStatus.OK)).body as T;
const resolve = (s: Staff, id: string, body: object = { reason: 'driver confirmed by phone' }, key?: string) =>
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
                        commission_bp, commission_minor, created_at)
     SELECT $1, $2, id, $3, 5, 'moto', pickup, dropoff, 8765, 'KHR', 1500, 1314, now() - $4::interval FROM q RETURNING id`,
    [rider, assigned, status, age, PICKUP.lng, PICKUP.lat],
  );
  return id;
}

async function flag(rideId?: string, { reason = 'no_heartbeat', at = null as string | null, resolved = false } = {}): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>(
    `INSERT INTO ride_flags (ride_id, reason, created_at, resolved_at)
     VALUES ($1, $2, coalesce($3::timestamptz, now()), CASE WHEN $4::boolean THEN now() END) RETURNING id::text AS id`,
    [rideId ?? (await ride({ status: 'in_progress' })), reason, at, resolved],
  );
  return id;
}

const row = async (flagId: string) =>
  (
    await sql<{ resolved_at: Date | null; resolved_by: string | null; resolution_reason: string | null }[]>(
      'SELECT resolved_at, resolved_by, resolution_reason FROM ride_flags WHERE id = $1',
      [flagId],
    )
  )[0];
const OPEN = { resolved_at: null, resolved_by: null, resolution_reason: null };
const auditRows = () =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id, action, permission, target_type, target_id, reason, ip, before, after FROM admin_audit_log ORDER BY id`,
  );
const link = async (s: Staff, userId: string): Promise<Staff> => {
  await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, userId]);
  return sessionFor(s.id);
};
const csRole = async () => (await sql<{ id: string }[]>(`SELECT id FROM staff_roles WHERE slug = 'customer_service'`))[0].id;

beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.init();
});
// Each test sees only its own queue
beforeEach(() => sql('DELETE FROM ride_flags'));
afterEach(() => jest.restoreAllMocks());
afterAll(() => app.close());

describe('access', () => {
  const calls = [
    { name: 'list', run: (s: Staff) => get(s, LIST) },
    { name: 'detail', run: (s: Staff, id: string) => get(s, one(id)) },
    { name: 'resolve', run: (s: Staff, id: string) => resolve(s, id) },
  ];

  it('refuses each route without either permission, holding all the others', async () => {
    for (const call of calls) {
      const rideId = await ride({ status: 'in_progress' });
      const id = await flag(rideId);
      for (const missing of PERMS) {
        const s = await staffWithPerms(...adminPermissionSchema.options.filter((p) => p !== missing));
        const refused = await call.run(s, id).expect(HttpStatus.FORBIDDEN);
        expect(refused.text).not.toContain(rideId);
        expect(await row(id)).toEqual(OPEN);
      }
      const res = await call.run(await staffWithPerms(...PERMS), id).expect(HttpStatus.OK);
      expect(res.text).toContain(rideId);
      expect(res.headers['cache-control']).toBe('no-store');
      await sql('DELETE FROM ride_flags');
    }
  });

  it('needs a staff session, and the CSRF token to resolve', async () => {
    const id = await flag();
    const actor = await signIn(app);
    for (const url of [LIST, one(id)]) {
      await http().get(url).expect(HttpStatus.UNAUTHORIZED);
      await http().get(url).set(actor.auth).expect(HttpStatus.UNAUTHORIZED);
    }
    const body = { reason: 'x' };
    await http().post(`${one(id)}/resolve`).send(body).expect(HttpStatus.UNAUTHORIZED);
    await http().post(`${one(id)}/resolve`).set(actor.auth).send(body).expect(HttpStatus.UNAUTHORIZED);
    const s = await staffWithPerms(...PERMS);
    await http().post(`${one(id)}/resolve`).set('cookie', s.cookie).send(body).expect(HttpStatus.FORBIDDEN);
    expect(await row(id)).toEqual(OPEN);
  });

  it('stops at the next request once the role is taken away', async () => {
    const id = await flag();
    const s = await staffWithPerms(...PERMS);
    await ok(s, LIST);
    await ok(s, one(id));
    await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [s.id]);
    for (const call of calls) await call.run(s, id).expect(HttpStatus.FORBIDDEN);
    expect(await row(id)).toEqual(OPEN);
  });
});

describe('what the answers hold', () => {
  it('gives the same exact fields in the list and on one flag, open or resolved, and no person or place', async () => {
    const rider = await user();
    const d = await driver();
    const rideId = await ride({ riderId: rider.id, driverId: d.id, status: 'in_progress' });
    const open = await flag(rideId, { reason: 'over_cap' });
    const done = await flag(rideId);
    const resolver = await staffWith([await customRole(PERMS)], 'Sok Dara');
    await resolve(resolver, done, { reason: 'trip ended by phone' }).expect(HttpStatus.OK);

    const s = await superAdmin();
    const list = await get(s, LIST).expect(HttpStatus.OK);
    const page = list.body as Page;
    expect(Object.keys(page).sort()).toEqual(['items', 'nextCursor']);
    expect(page.items.map((i) => i.id).sort()).toEqual([open, done].sort());
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
      const detail = await get(s, one(item.id)).expect(HttpStatus.OK);
      expect(detail.body).toEqual(item);
      for (const secret of [rider.phone, d.phone, rider.id, d.id, resolver.id, s.id, String(PICKUP.lat), String(PICKUP.lng)]) {
        expect(detail.text + list.text).not.toContain(secret);
      }
    }
    expect(await ok(s, one(open))).toEqual({
      id: open,
      rideId,
      rideStatus: 'in_progress',
      reason: 'over_cap',
      createdAt: expect.stringMatching(ISO) as string,
      resolvedAt: null,
      resolvedByName: null,
      resolutionReason: null,
    });
    expect(await ok(s, one(done))).toMatchObject({
      reason: 'no_heartbeat',
      resolvedAt: expect.stringMatching(ISO) as string,
      resolvedByName: 'Sok Dara',
      resolutionReason: 'trip ended by phone',
    });
  });
});

describe('flags staff may not see', () => {
  const gone = async (s: Staff, id: string) => {
    const detail = await get(s, one(id)).expect(HttpStatus.NOT_FOUND);
    const resolved = await resolve(s, id).expect(HttpStatus.NOT_FOUND);
    expect(resolved.text).toBe(detail.text);
    expect(await row(id)).toEqual(OPEN);
    return detail.text;
  };

  it("hides the caller's own rides, as rider or driver, super admin included", async () => {
    for (const staff of [await staffWithPerms(...PERMS), await superAdmin()]) {
      await sql('DELETE FROM ride_flags');
      const me = (await driver()).id;
      const s = await link(staff, me);
      const other = await flag();
      const rides = [await ride({ riderId: me }), await ride({ driverId: me })];
      const mine = [await flag(rides[0]), await flag(rides[1])];
      expect(await listed(s)).toEqual([other]);
      for (const rideId of rides) expect(await listed(s, `&rideId=${rideId.toUpperCase()}`)).toEqual([]);
      for (const id of mine) await gone(s, id);
    }
  });

  it('shows a ride still searching to staff with and without a linked account', async () => {
    const unlinked = await staffWithPerms(...PERMS);
    const linked = await link(await staffWithPerms(...PERMS), (await user()).id);
    for (const s of [unlinked, linked]) {
      await sql('DELETE FROM ride_flags');
      const id = await flag(await ride({ driverId: null, status: 'searching' }));
      expect(await listed(s)).toEqual([id]);
      expect(await ok(s, one(id))).toMatchObject({ rideStatus: 'searching' });
      await resolve(s, id).expect(HttpStatus.OK);
    }
  });

  it('keeps customer service to 90 days on the list, one flag and resolve', async () => {
    const s = await staffWith([await csRole(), await customRole(['rides.flags.resolve'])]);
    const inside = await flag(await ride({ age: '90 days -1 minute' }));
    const outside = await flag(await ride({ age: '90 days 1 minute' }));
    expect(await listed(s)).toEqual([inside]);
    await ok(s, one(inside));
    await gone(s, outside);
    await resolve(s, inside).expect(HttpStatus.OK);

    await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [s.id, await customRole(['rides.view'])]);
    expect((await listed(s)).sort()).toEqual([inside, outside].sort());
    await ok(s, one(outside));
    await resolve(s, outside).expect(HttpStatus.OK);
  });

  it('answers unknown, own and out-of-window flags with the same 404', async () => {
    const me = (await user()).id;
    const s = await link(await staffWith([await csRole(), await customRole(['rides.flags.resolve'])]), me);
    const own = await flag(await ride({ riderId: me }));
    const old = await flag(await ride({ age: '91 days' }));
    const bodies = [await gone(s, own), await gone(s, old), (await get(s, one('999999999')).expect(HttpStatus.NOT_FOUND)).text];
    bodies.push((await resolve(s, '999999999').expect(HttpStatus.NOT_FOUND)).text);
    expect(JSON.parse(bodies[0])).toMatchObject({ message: 'Flag not found' });
    expect(new Set(bodies).size).toBe(1);
  });
});

describe('the list', () => {
  // Two rows on the same instant, others a microsecond apart; limit 2 ends the first page between the tied ones
  const TIMES = ['000000', '000001', '000002', '000002', '000003'].map((us) => `2026-03-01T00:00:00.${us}Z`);

  it('pages newest first without a gap or a repeat', async () => {
    const rideId = await ride();
    const rows = [];
    for (const at of TIMES) rows.push({ id: await flag(rideId, { at, resolved: true }), at });
    rows.sort((a, b) => (a.at === b.at ? Number(b.id) - Number(a.id) : a.at < b.at ? 1 : -1));
    const s = await staffWithPerms(...PERMS);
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
    const rideId = await ride({ status: 'in_progress' });
    const open = await flag(rideId, { at: '2026-03-02T00:00:00Z' });
    const done = await flag(rideId, { at: '2026-03-01T00:00:00Z', reason: 'over_cap', resolved: true });
    const other = await flag(undefined, { at: '2026-03-03T00:00:00Z' });
    const s = await staffWithPerms(...PERMS);
    expect(await listed(s)).toEqual([other, open, done]);
    expect(await listed(s, '&status=open')).toEqual([other, open]);
    expect(await listed(s, '&status=resolved')).toEqual([done]);
    expect(await listed(s, `&rideId=${rideId}`)).toEqual([open, done]);
    expect(await listed(s, `&rideId=${rideId.toUpperCase()}&status=open`)).toEqual([open]);
    expect(await listed(s, `&rideId=${randomUUID()}`)).toEqual([]);
  });

  it('refuses a bad query or flag id with 400', async () => {
    const s = await superAdmin();
    for (const query of ['cursor=nonsense', 'limit=0', 'limit=101', 'status=bad', 'rideId=bad']) {
      await get(s, `${LIST}?${query}`).expect(HttpStatus.BAD_REQUEST);
    }
    for (const id of ['0', 'abc', '1.5', '9223372036854775808']) {
      await get(s, one(id)).expect(HttpStatus.BAD_REQUEST);
      await resolve(s, id).expect(HttpStatus.BAD_REQUEST);
    }
    await get(s, one('9223372036854775807')).expect(HttpStatus.NOT_FOUND);
    await resolve(s, '9223372036854775807').expect(HttpStatus.NOT_FOUND);
  });
});

describe('resolve', () => {
  // A trip with something in every table a resolve must leave alone
  async function trip() {
    const d = await driver();
    const rideId = await ride({ driverId: d.id, status: 'in_progress' });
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

  it('records who, when and why once, and touches nothing else', async () => {
    const { rideId, untouched } = await trip();
    const id = await flag(rideId, { reason: 'over_cap' });
    const s = await staffWith([await customRole(PERMS)], 'Sok Dara');
    const before = await untouched();
    const audited = (await auditRows()).length;

    const body = (await resolve(s, id, { reason: '  rider is safe  ' }).expect(HttpStatus.OK)).body as Flag;
    expect(body).toEqual({
      id,
      rideId,
      rideStatus: 'in_progress',
      reason: 'over_cap',
      createdAt: expect.stringMatching(ISO) as string,
      resolvedAt: expect.stringMatching(ISO) as string,
      resolvedByName: 'Sok Dara',
      resolutionReason: 'rider is safe',
    });
    expect(await ok(s, one(id))).toEqual(body);
    const stored = await row(id);
    expect([stored.resolved_by, stored.resolution_reason]).toEqual([s.id, 'rider is safe']);
    expect(stored.resolved_at?.toISOString()).toBe(body.resolvedAt);
    expect((await auditRows()).slice(audited)).toEqual([
      {
        staff_user_id: s.id,
        action: 'ride.flag_resolve',
        permission: 'rides.flags.resolve',
        target_type: 'ride',
        target_id: rideId,
        reason: 'rider is safe',
        ip: expect.stringContaining('127.0.0.1') as string,
        before: null,
        after: { flagId: id, flag: 'over_cap' },
      },
    ]);
    expect(await untouched()).toEqual(before);

    const again = await resolve(await superAdmin(), id, { reason: 'second opinion' }).expect(HttpStatus.CONFLICT);
    expect(again.body).toEqual(ALREADY);
    expect(await row(id)).toEqual(stored);
    expect((await auditRows()).length).toBe(audited + 1);
  });

  it('refuses a missing, blank, too long or NUL reason and writes nothing', async () => {
    const id = await flag();
    const s = await staffWithPerms(...PERMS);
    const audited = (await auditRows()).length;
    for (const body of [{}, { reason: '' }, { reason: ' \u00a0 ' }, { reason: 'x'.repeat(1001) }, { reason: 'a\u0000b' }]) {
      await resolve(s, id, body).expect(HttpStatus.BAD_REQUEST);
    }
    expect(await row(id)).toEqual(OPEN);
    expect((await auditRows()).length).toBe(audited);
    await resolve(s, id, { reason: 'x'.repeat(1000) }).expect(HttpStatus.OK);
  });

  it('leaves the flag open when the audit line cannot be written', async () => {
    const id = await flag();
    const append = jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('audit down'));
    await resolve(await staffWithPerms(...PERMS), id).expect(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(append).toHaveBeenCalledTimes(1);
    expect(await row(id)).toEqual(OPEN);
  });

  it('lets exactly one of two staff resolving at once win', async () => {
    const names = ['Winner A', 'Winner B'];
    const role = await customRole(PERMS);
    const staff = [await staffWith([role], names[0]), await staffWith([role], names[1])];
    for (let round = 0; round < 5; round++) {
      const id = await flag();
      const audited = (await auditRows()).length;
      await using gate = await holdLock(db(), 'SELECT 1 FROM ride_flags WHERE id = $1 FOR UPDATE', [id]);
      // Building the request doesn't send it; then() does
      const racing = staff.map((s, i) => resolve(s, id, { reason: names[i] }).then((r) => r));
      await gate.arrived(2);
      await gate.release();
      const results = await Promise.all(racing);
      expect(results.map((r) => r.status).sort()).toEqual([HttpStatus.OK, HttpStatus.CONFLICT]);
      const win = results.findIndex((r) => r.status === Number(HttpStatus.OK));
      expect(results[1 - win].body).toEqual(ALREADY);
      expect(await row(id)).toMatchObject({ resolved_by: staff[win].id, resolution_reason: names[win] });
      expect((await auditRows()).slice(audited)).toEqual([expect.objectContaining({ staff_user_id: staff[win].id, reason: names[win] })]);
    }
  });

  // The resolve waits for the staff row, so the change commits before the transaction reads its actor
  async function whileWaiting(s: Staff, id: string, change: (run: (q: string, p: unknown[]) => Promise<unknown>) => Promise<unknown>) {
    await using gate = await holdLock(db(), 'SELECT 1 FROM staff_users WHERE id = $1 FOR UPDATE', [s.id]);
    const waiting = resolve(s, id).then((r) => r);
    await gate.arrived(1);
    await change((q, p) => gate.manager.query(q, p));
    await gate.release();
    const res = await waiting;
    expect(await row(id)).toEqual(OPEN);
    return res.status;
  }

  const revoke = (s: Staff, roleId: string) => (run: (q: string, p: unknown[]) => Promise<unknown>) =>
    run('DELETE FROM staff_role_assignments WHERE staff_user_id = $1 AND role_id = $2', [s.id, roleId]);

  it('checks the permission again after waiting', async () => {
    for (const lost of PERMS) {
      const roles = new Map([
        [PERMS[0], await customRole([PERMS[0]])],
        [PERMS[1], await customRole([PERMS[1]])],
      ]);
      const s = await staffWith([...roles.values()]);
      expect(await whileWaiting(s, await flag(), revoke(s, roles.get(lost)!))).toBe(HttpStatus.FORBIDDEN);
    }
  });

  it('checks the linked account again after waiting', async () => {
    const rider = (await user()).id;
    const s = await staffWithPerms(...PERMS);
    const id = await flag(await ride({ riderId: rider }));
    expect(await whileWaiting(s, id, (run) => run('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, rider]))).toBe(
      HttpStatus.NOT_FOUND,
    );
  });

  it('checks the window again after waiting', async () => {
    const wide = await customRole(['rides.view']);
    const s = await staffWith([await csRole(), await customRole(['rides.flags.resolve']), wide]);
    const id = await flag(await ride({ age: '91 days' }));
    expect(await whileWaiting(s, id, revoke(s, wide))).toBe(HttpStatus.NOT_FOUND);
  });
});

describe('idempotency', () => {
  it('replays one decision, and refuses the key for another body', async () => {
    const id = await flag();
    const s = await staffWithPerms(...PERMS);
    const audited = (await auditRows()).length;
    const key = randomUUID();
    const first = await resolve(s, id, { reason: 'done' }, key).expect(HttpStatus.OK);
    const replay = await resolve(s, id, { reason: 'done' }, key).expect(HttpStatus.OK);
    expect(replay.body).toEqual(first.body);
    await resolve(s, id, { reason: 'other' }, key).expect(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((await auditRows()).length).toBe(audited + 1);
  });

  it('does not replay to a caller who may no longer see the ride or resolve flags', async () => {
    const rider = (await user()).id;
    const rideId = await ride({ riderId: rider });
    const id = await flag(rideId);
    const resolveRole = await customRole(['rides.flags.resolve']);
    const s = await staffWith([await customRole(['rides.view']), resolveRole]);
    const key = randomUUID();
    await resolve(s, id, { reason: 'done' }, key).expect(HttpStatus.OK);
    await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, rider]);
    const hidden = await resolve(s, id, { reason: 'done' }, key).expect(HttpStatus.NOT_FOUND);
    expect(hidden.text).not.toContain(rideId);
    await sql('UPDATE staff_users SET linked_user_id = NULL WHERE id = $1', [s.id]);
    // rides.view stays, so only the route's guard can refuse: a replay never reaches the transaction
    await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1 AND role_id = $2', [s.id, resolveRole]);
    await resolve(s, id, { reason: 'done' }, key).expect(HttpStatus.FORBIDDEN);
  });
});
