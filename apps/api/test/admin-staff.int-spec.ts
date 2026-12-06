import { randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { ADMIN_PERMISSIONS, type AdminStaffListPage, type StaffAccountDetail } from '@lern/contracts';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource, type QueryRunner } from 'typeorm';
import { createSuperAdmin } from '../src/admin/create-super-admin';
import { StaffAuthRepository } from '../src/admin/staff-auth.repository';
import { hashSessionToken } from '../src/admin/staff-auth.service';
import { bootApp, signIn, uniquePhone } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';

type Staff = { id: string; cookie: string; csrf: string; sessionId: string };
type Method = 'post' | 'put' | 'patch' | 'delete';

let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const get = (path: string, s: Staff) => http().get(path).set('cookie', s.cookie);
const send = (s: Staff, method: Method, path: string, body?: object, key?: string) => {
  const req = http()[method](path).set('cookie', s.cookie).set('x-csrf-token', s.csrf);
  if (key) void req.set('idempotency-key', key);
  return body === undefined ? req : req.send(body);
};
const me = (s: Staff) => get('/admin/auth/me', s);

const slug = () => `r_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

// A live session straight in the table: no login round trip, so this suite never touches the login rate limits
async function sessionFor(staffUserId: string, extra = '', sessionId?: string): Promise<Staff> {
  const raw = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const [{ id }] = await sql<{ id: string }[]>(
    `INSERT INTO staff_sessions (id, staff_user_id, token_hash, csrf_token, expires_at, created_ip, user_agent)
     VALUES (coalesce($4::uuid, gen_random_uuid()), $1, $2, $3, now() + interval '8 hours', '203.0.113.7', 'probe') RETURNING id`,
    [staffUserId, hashSessionToken(raw), csrf, sessionId ?? null],
  );
  if (extra) await sql(`UPDATE staff_sessions SET ${extra} WHERE id = $1`, [id]);
  return { id: staffUserId, cookie: `lern_staff=${raw}`, csrf, sessionId: id };
}

async function superAdmin(): Promise<Staff> {
  const { id } = await createSuperAdmin(db(), { email: `sa-${randomUUID()}@lern.example`, displayName: 'SA', password: 'correct horse battery' });
  return sessionFor(id);
}

async function staffWith(roleIds: string[], displayName = 'Staff', email = `staff-${randomUUID()}@lern.example`): Promise<Staff> {
  const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_users (email, display_name) VALUES ($1, $2) RETURNING id`, [email, displayName]);
  for (const roleId of roleIds) await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [id, roleId]);
  return sessionFor(id);
}

const roleId = async (s: string) => (await sql<{ id: string }[]>('SELECT id FROM staff_roles WHERE slug = $1', [s]))[0].id;
async function customRole(permissions: string[], assignableBy: string[] = []): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_roles (slug, name) VALUES ($1, 'Probe') RETURNING id`, [slug()]);
  await sql('INSERT INTO staff_role_permissions (role_id, permission) SELECT $1, unnest($2::text[])', [id, permissions]);
  await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) SELECT $1, unnest($2::uuid[])', [id, assignableBy]);
  return id;
}
const staffWithPerms = async (...permissions: string[]) => staffWith([await customRole(permissions)]);
// A role that may invite into another one (an outbound delegation)
async function delegatingRole(permissions: string[]): Promise<string> {
  const id = await customRole(permissions);
  await customRole([], [id]);
  return id;
}
const manager = () => staffWithPerms('staff.view', 'staff.manage', 'users.view', 'drivers.view');
const appUser = async () =>
  (await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [await uniquePhone(app)]))[0].id;

const audit = (targetId: string) =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id AS "staffUserId", action, permission, target_type AS "targetType", target_id AS "targetId", reason, ip, before, after
     FROM admin_audit_log WHERE target_id = $1 ORDER BY id`,
    [targetId],
  );
const account = async (id: string) =>
  (await sql<{ status: string; disabled: boolean; linkedUserId: string | null }[]>(
    `SELECT status, disabled_at IS NOT NULL AS disabled, linked_user_id AS "linkedUserId" FROM staff_users WHERE id = $1`,
    [id],
  ))[0];
const liveSessions = async (staffUserId: string) =>
  (await sql<{ n: number }[]>('SELECT count(*)::int AS n FROM staff_sessions WHERE staff_user_id = $1 AND revoked_at IS NULL', [staffUserId]))[0].n;
const assignments = (staffUserId: string) =>
  sql<{ roleId: string; assignedBy: string | null; assignedAt: string }[]>(
    `SELECT role_id AS "roleId", assigned_by AS "assignedBy", assigned_at::text AS "assignedAt"
     FROM staff_role_assignments WHERE staff_user_id = $1 ORDER BY role_id`,
    [staffUserId],
  );
const sorted = (ids: string[]) => [...ids].sort();
const effectiveSuperAdmins = async () =>
  (
    await sql<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM staff_users u
       WHERE u.status = 'active' AND u.is_super_admin
         AND EXISTS (SELECT 1 FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id WHERE a.staff_user_id = u.id AND r.slug = 'super_admin')`,
    )
  )[0].n;
const link = (staffUserId: string, userId: string) => sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [staffUserId, userId]);

// A transaction on its own connection, rolled back and released whatever happens, so a failed test never leaks its locks
async function inTx(fn: (qr: QueryRunner) => Promise<void>): Promise<void> {
  const qr = db().createQueryRunner();
  await qr.connect();
  await qr.startTransaction();
  try {
    await fn(qr);
    await qr.commitTransaction();
  } finally {
    if (qr.isTransactionActive) await qr.rollbackTransaction();
    await qr.release();
  }
}

// Waits until `n` statements wait on a lock (counted from another connection, only those LIKE `queryLike` when given);
// fails if a racer answers first, which means it never waited for the lock it should take
async function blocked(pending: Promise<unknown>[], n: number, queryLike = '%'): Promise<void> {
  let done = false;
  for (const p of pending) void p.then(() => (done = true), () => (done = true));
  for (const end = Date.now() + 10_000; ; ) {
    if (done) throw new Error('answered without waiting for the lock');
    const [{ waiting }] = await sql<{ waiting: number }[]>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
      [queryLike],
    );
    if (waiting === n) return;
    if (Date.now() > end) throw new Error(`not all ${n} racers blocked (${waiting})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Records every statement sent while fn runs (EntityManager.query goes through DataSource.query too)
async function capturingSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  const spy = jest.spyOn(DataSource.prototype, 'query');
  try {
    const result = await fn();
    return { result, queries: spy.mock.calls.map(([q]) => q.replace(/\s+/g, ' ')) };
  } finally {
    spy.mockRestore();
  }
}

const SECRET_KEYS = /token_?hash|csrf_?token|password_?hash|tokenHash|csrfToken|passwordHash/i;

beforeAll(async () => {
  // Own database: the race gates count lock waiters database-wide, and disable locks every active super admin
  app = await (await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' })).init();
});
afterAll(() => app.close());

const WRITES = (id: string, sessionId: string = randomUUID()): [Method, string, object | undefined][] => [
  ['post', `/admin/staff/${id}/disable`, { reason: 'r' }],
  ['post', `/admin/staff/${id}/enable`, {}],
  ['put', `/admin/staff/${id}/roles`, { roleIds: [], reason: 'r' }],
  ['patch', `/admin/staff/${id}/linked-user`, { linkedUserId: null }],
  ['delete', `/admin/staff/${id}/sessions/${sessionId}`, undefined],
  ['post', `/admin/staff/${id}/sessions/revoke-all`, {}],
];

describe('guard', () => {
  it('is 401 without a staff session, rider bearer token included, and never cached', async () => {
    const rider = await signIn(app);
    const target = await staffWith([]);
    for (const path of ['/admin/staff', `/admin/staff/${target.id}`]) {
      const res = await http().get(path);
      expect([res.status, res.headers['cache-control']]).toEqual([HttpStatus.UNAUTHORIZED, 'no-store']);
      expect((await http().get(path).set(rider.auth)).status).toBe(HttpStatus.UNAUTHORIZED);
    }
    for (const [method, path, body] of WRITES(target.id)) {
      expect((await http()[method](path).set(rider.auth).send(body)).status).toBe(HttpStatus.UNAUTHORIZED);
    }
    expect(await account(target.id)).toMatchObject({ status: 'active' });
  });

  it('is 403 on a write without the session’s CSRF token, and writes nothing', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    for (const [method, path, body] of WRITES(target.id, target.sessionId)) {
      const missing = await http()[method](path).set('cookie', sa.cookie).send(body);
      expect([missing.status, missing.headers['cache-control']]).toEqual([HttpStatus.FORBIDDEN, 'no-store']);
      expect((await http()[method](path).set('cookie', sa.cookie).set('x-csrf-token', 'wrong').send(body)).status).toBe(HttpStatus.FORBIDDEN);
    }
    expect(await account(target.id)).toMatchObject({ status: 'active' });
    expect(await liveSessions(target.id)).toBe(1);
    expect(await audit(target.id)).toEqual([]);
  });

  it('keeps reads to staff.view and writes to staff.manage', async () => {
    const target = await staffWith([]);
    const noView = await staffWithPerms('staff.manage', 'staff.invite');
    for (const path of ['/admin/staff', `/admin/staff/${target.id}`]) {
      const res = await get(path, noView);
      expect([res.status, res.headers['cache-control']]).toEqual([HttpStatus.FORBIDDEN, 'no-store']);
    }
    const viewer = await staffWithPerms('staff.view', 'staff.invite', 'roles.manage');
    for (const [method, path, body] of WRITES(target.id, target.sessionId)) {
      expect([path, (await send(viewer, method, path, body)).status]).toEqual([path, HttpStatus.FORBIDDEN]);
    }
    expect(await liveSessions(target.id)).toBe(1);
    expect(await audit(target.id)).toEqual([]);
  });

  it('keeps the writes that answer with the account to staff.view and staff.manage, checked before the lookup', async () => {
    const target = await staffWith([]);
    const noView = await staffWithPerms('staff.manage', 'staff.invite', 'users.view');
    for (const id of [target.id, randomUUID()]) {
      for (const [method, path, body] of WRITES(id).slice(0, 4)) {
        expect([path, (await send(noView, method, path, body)).status]).toEqual([path, HttpStatus.FORBIDDEN]);
      }
    }
    expect(await account(target.id)).toEqual({ status: 'active', disabled: false, linkedUserId: null });
    expect(await assignments(target.id)).toEqual([]);
    expect(await audit(target.id)).toEqual([]);
    // Ending sessions answers with no account detail: staff.manage alone still does it
    expect((await send(noView, 'delete', `/admin/staff/${target.id}/sessions/${target.sessionId}`)).status).toBe(HttpStatus.NO_CONTENT);
    expect((await send(noView, 'post', `/admin/staff/${target.id}/sessions/revoke-all`, {})).status).toBe(HttpStatus.OK);
  });

  it('refuses every write on the own account, in any case spelling, even to the super admin', async () => {
    const sa = await superAdmin();
    for (const id of [sa.id, sa.id.toUpperCase()]) {
      for (const [method, path, body] of WRITES(id, sa.sessionId)) {
        expect([path, (await send(sa, method, path, body)).status]).toEqual([path, HttpStatus.FORBIDDEN]);
      }
    }
    // The rule runs before validation: a malformed request on the own account is still refused as self-action
    for (const [method, path, body] of [
      ['post', `/admin/staff/${sa.id}/disable`, {}],
      ['post', `/admin/staff/${sa.id}/enable`, { reason: ' ' }],
      ['put', `/admin/staff/${sa.id}/roles`, {}],
      ['patch', `/admin/staff/${sa.id}/linked-user`, {}],
      ['delete', `/admin/staff/${sa.id}/sessions/not-a-uuid`, undefined],
      ['post', `/admin/staff/${sa.id}/sessions/revoke-all`, { reason: '' }],
    ] as const) {
      expect([path, (await send(sa, method, path, body)).status]).toEqual([path, HttpStatus.FORBIDDEN]);
    }
    expect(await account(sa.id)).toMatchObject({ status: 'active' });
    expect(await liveSessions(sa.id)).toBe(1);
    expect(await audit(sa.id)).toEqual([]);
  });

  it('is 400 for a malformed id or session id, and 404 for an unknown staff member', async () => {
    const sa = await superAdmin();
    expect((await get('/admin/staff/not-a-uuid', sa)).status).toBe(HttpStatus.BAD_REQUEST);
    for (const [method, path, body] of WRITES('not-a-uuid')) {
      expect([path, (await send(sa, method, path, body)).status]).toEqual([path, HttpStatus.BAD_REQUEST]);
    }
    const target = await staffWith([]);
    expect((await send(sa, 'delete', `/admin/staff/${target.id}/sessions/not-a-uuid`)).status).toBe(HttpStatus.BAD_REQUEST);
    const unknown = randomUUID();
    const res = await get(`/admin/staff/${unknown}`, sa);
    expect([res.status, res.headers['cache-control']]).toEqual([HttpStatus.NOT_FOUND, 'no-store']);
    for (const [method, path, body] of WRITES(unknown)) {
      expect([path, (await send(sa, method, path, body)).status]).toEqual([path, HttpStatus.NOT_FOUND]);
    }
  });
});

describe('reads', () => {
  const list = (s: Staff, q: object) => get('/admin/staff', s).query(q);

  it('filters by status, role and a literal search of email or display name', async () => {
    const viewer = await staffWithPerms('staff.view');
    const t = randomUUID().replaceAll('-', '').slice(0, 10);
    const role = await customRole(['users.view']);
    const pct = await staffWith([role], `${t}%q`);
    await staffWith([], `${t}Aq`);
    const under = await staffWith([], `${t}_w`);
    await staffWith([], `${t}Bw`);
    const slash = await staffWith([], `${t}\\z`);
    await staffWith([], `${t}z`);
    const byEmail = await staffWith([], 'Someone', `${t}-mail@lern.example`);
    const ids = async (q: Record<string, string>) => {
      const res = await list(viewer, q);
      expect(res.status).toBe(HttpStatus.OK);
      return sorted((res.body as AdminStaffListPage).items.map((i) => i.id));
    };
    const { result: byPercent, queries } = await capturingSql(() => ids({ search: `${t}%` }));
    expect(byPercent).toEqual([pct.id]);
    // The literal search keeps its escape character spelled out in the SQL, not left to the LIKE default
    const searches = queries.filter((q) => q.includes('ILIKE'));
    expect(searches).toHaveLength(1);
    expect(searches[0]).toContain(`u.email ILIKE $3 ESCAPE '\\' OR u.display_name ILIKE $3 ESCAPE '\\'`);
    expect(await ids({ search: `${t}_` })).toEqual([under.id]);
    expect(await ids({ search: `${t}\\` })).toEqual([slash.id]);
    expect(await ids({ search: `${t.toUpperCase()}-MAIL` })).toEqual([byEmail.id]);
    expect(await ids({ search: t, roleId: role.toUpperCase() })).toEqual([pct.id]);
    await sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [under.id]);
    expect(await ids({ search: t, status: 'disabled' })).toEqual([under.id]);
    expect(await ids({ search: t, status: 'active' })).toHaveLength(6);
    const [item] = ((await list(viewer, { search: `${t}%` })).body as AdminStaffListPage).items;
    expect(item).toEqual({
      id: pct.id,
      email: expect.any(String) as string,
      displayName: `${t}%q`,
      status: 'active',
      isSuperAdmin: false,
      linkedUserId: null,
      disabledAt: null,
      createdAt: expect.stringMatching(/Z$/) as string,
      roles: [{ id: role, slug: expect.any(String) as string, name: 'Probe', isSystem: false }],
      activeSessionCount: 1,
    });
  });

  it('pages newest first through staff sharing one created_at, with no gaps or repeats', async () => {
    const viewer = await staffWithPerms('staff.view');
    const t = randomUUID().replaceAll('-', '').slice(0, 10);
    // One statement: every row gets the same now()
    await sql(`INSERT INTO staff_users (email, display_name) SELECT $1 || g || '@lern.example', $1 FROM generate_series(1, 5) g`, [t]);
    const seen: string[] = [];
    let next: string | null = null;
    let pages = 0;
    do {
      const res = await list(viewer, { search: t, limit: 2, ...(next ? { cursor: next } : {}) });
      expect(res.status).toBe(HttpStatus.OK);
      const page = res.body as AdminStaffListPage;
      seen.push(...page.items.map((i) => i.id));
      next = page.nextCursor;
      pages++;
    } while (next && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toEqual([...seen].sort().reverse());
  });

  it('is 400 for a bad filter or cursor', async () => {
    const viewer = await staffWithPerms('staff.view');
    const notJson = Buffer.from('nope').toString('base64url');
    const badId = Buffer.from(JSON.stringify({ at: '2026-12-05T00:00:00.000000Z', id: '42' })).toString('base64url');
    for (const q of [{ cursor: notJson }, { cursor: badId }, { cursor: 'ab!c' }, { limit: 0 }, { limit: 101 }, { status: 'gone' }, { roleId: 'x' }, { search: ' ' }]) {
      expect([q, (await list(viewer, q)).status]).toEqual([q, HttpStatus.BAD_REQUEST]);
    }
  });

  it('shows only live sessions, never a secret, and none for a disabled account', async () => {
    const viewer = await staffWithPerms('staff.view');
    const target = await staffWith([]);
    await sessionFor(target.id, 'revoked_at = now()');
    await sessionFor(target.id, `expires_at = now()`);
    await sessionFor(target.id, `last_seen_at = now() - interval '31 minutes'`);
    const res = await get(`/admin/staff/${target.id.toUpperCase()}`, viewer);
    expect([res.status, res.headers['cache-control']]).toEqual([HttpStatus.OK, 'no-store']);
    const detail = res.body as StaffAccountDetail;
    expect(detail.activeSessionCount).toBe(1);
    expect(detail.activeSessions).toEqual([
      { id: target.sessionId, createdAt: expect.any(String) as string, lastSeenAt: expect.any(String) as string, expiresAt: expect.any(String) as string, createdIp: '203.0.113.7', userAgent: 'probe' },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(SECRET_KEYS);
    const listed = await get('/admin/staff', viewer).query({ limit: 100 });
    expect(listed.status).toBe(HttpStatus.OK);
    expect(JSON.stringify(listed.body)).not.toMatch(SECRET_KEYS);

    await sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [target.id]);
    const disabled = (await get(`/admin/staff/${target.id}`, viewer)).body as StaffAccountDetail;
    expect([disabled.status, disabled.activeSessionCount, disabled.activeSessions]).toEqual(['disabled', 0, []]);
  });
});

describe('disable and enable', () => {
  it('needs a written reason to disable, and changes nothing without one', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    for (const body of [{}, { reason: '' }, { reason: '   ' }, undefined]) {
      expect((await send(sa, 'post', `/admin/staff/${target.id}/disable`, body)).status).toBe(HttpStatus.BAD_REQUEST);
    }
    expect(await account(target.id)).toMatchObject({ status: 'active' });
    expect(await audit(target.id)).toEqual([]);
  });

  it('disables the account and ends its sessions in one step, audited; a repeat is 409, a retry replays', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    const second = await sessionFor(target.id);
    const key = randomUUID();
    const res = await send(sa, 'post', `/admin/staff/${target.id}/disable`, { reason: 'left the company' }, key);
    expect([res.status, res.headers['cache-control']]).toEqual([HttpStatus.OK, 'no-store']);
    expect(res.body).toMatchObject({ id: target.id, status: 'disabled', disabledAt: expect.any(String) as string, activeSessionCount: 0, activeSessions: [] });
    expect(await account(target.id)).toMatchObject({ status: 'disabled', disabled: true });
    expect(await liveSessions(target.id)).toBe(0);
    expect((await me(target)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await me(second)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect(await audit(target.id)).toEqual([
      {
        staffUserId: sa.id,
        action: 'staff.disable',
        permission: 'staff.manage',
        targetType: 'staff_user',
        targetId: target.id,
        reason: 'left the company',
        ip: expect.any(String) as string,
        before: { status: 'active', disabledAt: null },
        after: { status: 'disabled', disabledAt: expect.any(String) as string, revokedSessionCount: 2 },
      },
    ]);
    const replay = await send(sa, 'post', `/admin/staff/${target.id}/disable`, { reason: 'left the company' }, key);
    expect([replay.status, replay.body]).toEqual([HttpStatus.OK, res.body]);
    expect((await send(sa, 'post', `/admin/staff/${target.id}/disable`, { reason: 'again' }, randomUUID())).status).toBe(HttpStatus.CONFLICT);
    expect(await audit(target.id)).toHaveLength(1);

    // Enabling again does not bring the old sessions back
    expect((await send(sa, 'post', `/admin/staff/${target.id}/enable`)).status).toBe(HttpStatus.OK);
    expect((await me(target)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect(await liveSessions(target.id)).toBe(0);
  });

  it('enables with no body, an empty one or a reason, never a blank reason; a repeat is 409', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    const disable = async () => expect((await send(sa, 'post', `/admin/staff/${target.id}/disable`, { reason: 'r' })).status).toBe(HttpStatus.OK);
    await disable();
    expect((await send(sa, 'post', `/admin/staff/${target.id}/enable`, { reason: ' ' })).status).toBe(HttpStatus.BAD_REQUEST);
    expect(await account(target.id)).toMatchObject({ status: 'disabled' });
    for (const body of [undefined, {}, { reason: 'back' }]) {
      const res = await send(sa, 'post', `/admin/staff/${target.id}/enable`, body);
      expect([body, res.status]).toEqual([body, HttpStatus.OK]);
      expect(res.body).toMatchObject({ status: 'active', disabledAt: null });
      expect(await account(target.id)).toMatchObject({ status: 'active', disabled: false });
      expect((await send(sa, 'post', `/admin/staff/${target.id}/enable`, body)).status).toBe(HttpStatus.CONFLICT);
      if (body !== undefined && 'reason' in body) break;
      await disable();
    }
    const rows = await audit(target.id);
    expect(rows.map((r) => r.action)).toEqual(['staff.disable', 'staff.enable', 'staff.disable', 'staff.enable', 'staff.disable', 'staff.enable']);
    expect(rows.at(-1)).toMatchObject({ reason: 'back', before: { status: 'disabled' }, after: { status: 'active', disabledAt: null } });
  });

  it('keeps a manager off a super admin and off staff holding more than they do', async () => {
    const m = await manager();
    const sa = await superAdmin();
    const higher = await staffWith([await customRole(['ledger.view'])]);
    const cs90 = await staffWith([await customRole(['staff.manage', 'staff.view']), await roleId('customer_service')]);
    const delegating = await staffWith([await delegatingRole(['users.view'])]);
    // Holds every permission the super_admin role does, and is still not one
    const everything = await staffWithPerms(...ADMIN_PERMISSIONS);
    for (const [actor, target] of [
      [m, sa],
      [everything, await superAdmin()],
      [m, higher],
      [m, delegating],
      [cs90, await staffWith([await customRole(['rides.view'])])],
    ] as const) {
      expect((await send(actor, 'post', `/admin/staff/${target.id}/disable`, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
      expect(await account(target.id)).toMatchObject({ status: 'active' });
      await sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [target.id]);
      expect((await send(actor, 'post', `/admin/staff/${target.id}/enable`, {})).status).toBe(HttpStatus.FORBIDDEN);
      expect(await audit(target.id)).toEqual([]);
    }
    // Within scope: the manager may
    const peer = await staffWith([await customRole(['users.view'])]);
    expect((await send(m, 'post', `/admin/staff/${peer.id}/disable`, { reason: 'r' })).status).toBe(HttpStatus.OK);
  });
});

describe('PUT roles', () => {
  it('replaces the set, keeping who assigned an unchanged role and when, audited with ids and slugs', async () => {
    const sa = await superAdmin();
    const [a, b, c] = [await customRole(['users.view']), await customRole(['users.view']), await customRole(['users.view'])];
    const target = await staffWith([a, b]);
    await sql(`UPDATE staff_role_assignments SET assigned_at = now() - interval '1 day' WHERE staff_user_id = $1`, [target.id]);
    const [keptBefore] = (await assignments(target.id)).filter((r) => r.roleId === a);
    const res = await send(sa, 'put', `/admin/staff/${target.id}/roles`, { roleIds: [c.toUpperCase(), a], reason: 'moved team' });
    expect(res.status).toBe(HttpStatus.OK);
    expect(sorted((res.body as StaffAccountDetail).roles.map((r) => r.id))).toEqual(sorted([a, c]));
    const rows = await assignments(target.id);
    expect(rows.find((r) => r.roleId === a)).toEqual(keptBefore);
    expect(rows.find((r) => r.roleId === c)).toMatchObject({ assignedBy: sa.id });
    expect(rows.map((r) => r.roleId)).toEqual(sorted([a, c]));
    const slugs = Object.fromEntries(
      (await sql<{ id: string; slug: string }[]>('SELECT id, slug FROM staff_roles WHERE id = ANY($1::uuid[])', [[a, b, c]])).map((r) => [r.id, r.slug]),
    );
    const view = (ids: string[]) => ({ roleIds: sorted(ids), roleSlugs: sorted(ids.map((id) => slugs[id])) });
    expect(await audit(target.id)).toEqual([
      {
        staffUserId: sa.id,
        action: 'staff.roles.replace',
        permission: 'staff.manage',
        targetType: 'staff_user',
        targetId: target.id,
        reason: 'moved team',
        ip: expect.any(String) as string,
        before: view([a, b]),
        after: view([a, c]),
      },
    ]);
  });

  it('is 400 without a reason, for an unknown role or a repeated one, and changes nothing', async () => {
    const sa = await superAdmin();
    const a = await customRole(['users.view']);
    const target = await staffWith([a]);
    for (const body of [{ roleIds: [] }, { roleIds: [], reason: ' ' }, { roleIds: [randomUUID()], reason: 'r' }, { roleIds: [a, a.toUpperCase()], reason: 'r' }]) {
      expect([body, (await send(sa, 'put', `/admin/staff/${target.id}/roles`, body)).status]).toEqual([body, HttpStatus.BAD_REQUEST]);
    }
    expect((await assignments(target.id)).map((r) => r.roleId)).toEqual([a]);
    expect(await audit(target.id)).toEqual([]);
  });

  it('never adds or removes super_admin; the super admin may change the other roles of another super admin', async () => {
    const sa = await superAdmin();
    const other = await superAdmin();
    const superAdminRole = await roleId('super_admin');
    const x = await customRole(['users.view']);
    const plain = await staffWith([]);
    expect((await send(sa, 'put', `/admin/staff/${plain.id}/roles`, { roleIds: [superAdminRole], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(sa, 'put', `/admin/staff/${other.id}/roles`, { roleIds: [], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    const [kept] = await assignments(other.id);
    expect((await send(sa, 'put', `/admin/staff/${other.id}/roles`, { roleIds: [superAdminRole, x], reason: 'r' })).status).toBe(HttpStatus.OK);
    expect((await send(sa, 'put', `/admin/staff/${other.id}/roles`, { roleIds: [superAdminRole], reason: 'r' })).status).toBe(HttpStatus.OK);
    expect(await assignments(other.id)).toEqual([kept]);
    expect(await assignments(plain.id)).toEqual([]);
    expect((await audit(other.id)).map((r) => r.action)).toEqual(['staff.roles.replace', 'staff.roles.replace']);
  });

  it('keeps a manager from escalating: super admins, unheld permissions, the 90-day window, invite delegations', async () => {
    const m = await manager();
    const sa = await superAdmin();
    const peerRole = await customRole(['users.view']);
    const target = await staffWith([peerRole]);
    const cs = await roleId('customer_service');
    const cs90 = await staffWith([await customRole(['staff.manage', 'staff.view']), cs]);
    const csTarget = await staffWith([cs]);
    for (const [actor, t, roleIds] of [
      [m, sa, [await roleId('super_admin'), peerRole]],
      [m, target, [peerRole, await customRole(['ledger.view'])]],
      [m, target, [peerRole, await delegatingRole(['users.view'])]],
      [cs90, csTarget, [cs, await customRole(['rides.view'])]],
    ] as const) {
      const before = await assignments(t.id);
      expect((await send(actor, 'put', `/admin/staff/${t.id}/roles`, { roleIds, reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
      expect(await assignments(t.id)).toEqual(before);
      expect(await audit(t.id)).toEqual([]);
    }
    expect((await send(m, 'put', `/admin/staff/${target.id}/roles`, { roleIds: [], reason: 'r' })).status).toBe(HttpStatus.OK);
    expect(await assignments(target.id)).toEqual([]);
  });
});

describe('PATCH linked-user', () => {
  it('links and unlinks an app account, audited', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    const user = await appUser();
    const res = await send(sa, 'patch', `/admin/staff/${target.id}/linked-user`, { linkedUserId: user.toUpperCase(), reason: 'driver too' });
    expect([res.status, (res.body as StaffAccountDetail).linkedUserId]).toEqual([HttpStatus.OK, user]);
    expect(await account(target.id)).toMatchObject({ linkedUserId: user });
    expect((await send(sa, 'patch', `/admin/staff/${target.id}/linked-user`, { linkedUserId: null })).status).toBe(HttpStatus.OK);
    expect(await account(target.id)).toMatchObject({ linkedUserId: null });
    expect(await audit(target.id)).toEqual([
      expect.objectContaining({ action: 'staff.linked_user.update', permission: 'staff.manage', targetType: 'staff_user', reason: 'driver too', before: { linkedUserId: null }, after: { linkedUserId: user } }),
      expect.objectContaining({ action: 'staff.linked_user.update', reason: null, before: { linkedUserId: user }, after: { linkedUserId: null } }),
    ]);
  });

  it('is 403 for the actor’s own app account, 400 for an unknown one, 409 for one already linked, with no audit line', async () => {
    const sa = await superAdmin();
    const mine = await appUser();
    await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [sa.id, mine]);
    const taken = await appUser();
    await staffWith([]).then((s) => sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, taken]));
    const target = await staffWith([]);
    for (const [linkedUserId, status] of [
      [mine, HttpStatus.FORBIDDEN],
      [mine.toUpperCase(), HttpStatus.FORBIDDEN],
      [randomUUID(), HttpStatus.BAD_REQUEST],
      [taken, HttpStatus.CONFLICT],
    ] as const) {
      expect([linkedUserId, (await send(sa, 'patch', `/admin/staff/${target.id}/linked-user`, { linkedUserId })).status]).toEqual([linkedUserId, status]);
    }
    expect(await account(target.id)).toMatchObject({ linkedUserId: null });
    expect(await audit(target.id)).toEqual([]);
  });

  it('keeps a manager off a super admin’s or a higher staff member’s link', async () => {
    const m = await manager();
    for (const t of [await superAdmin(), await staffWith([await customRole(['ledger.view'])])]) {
      expect((await send(m, 'patch', `/admin/staff/${t.id}/linked-user`, { linkedUserId: await appUser() })).status).toBe(HttpStatus.FORBIDDEN);
      expect(await account(t.id)).toMatchObject({ linkedUserId: null });
    }
  });
});

describe('sessions', () => {
  it('ends one session of the staff member, audited without secrets, and leaves the others', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    const other = await sessionFor(target.id);
    const res = await send(sa, 'delete', `/admin/staff/${target.id}/sessions/${target.sessionId.toUpperCase()}`);
    expect([res.status, res.text]).toEqual([HttpStatus.NO_CONTENT, '']);
    expect((await me(target)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await me(other)).status).toBe(HttpStatus.OK);
    const rows = await audit(target.id);
    expect(rows).toEqual([
      expect.objectContaining({ staffUserId: sa.id, action: 'staff.session.revoke', permission: 'staff.manage', targetType: 'staff_user', targetId: target.id }),
    ]);
    expect(rows[0].before).toMatchObject({ id: target.sessionId, createdIp: '203.0.113.7', userAgent: 'probe' });
    expect(JSON.stringify(rows)).not.toMatch(SECRET_KEYS);
    // Already ended, or unknown
    for (const id of [target.sessionId, randomUUID()]) {
      expect((await send(sa, 'delete', `/admin/staff/${target.id}/sessions/${id}`)).status).toBe(HttpStatus.NOT_FOUND);
    }
    expect(await audit(target.id)).toHaveLength(1);
  });

  it('is 404 for another staff member’s session under this one’s id, which stays live', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    const bystander = await staffWith([]);
    expect((await send(sa, 'delete', `/admin/staff/${target.id}/sessions/${bystander.sessionId}`)).status).toBe(HttpStatus.NOT_FOUND);
    expect((await me(bystander)).status).toBe(HttpStatus.OK);
    expect(await audit(target.id)).toEqual([]);
    expect(await audit(bystander.id)).toEqual([]);
  });

  it('ends every session at once, with or without a reason, and counts them', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    await sessionFor(target.id);
    await sessionFor(target.id, 'revoked_at = now()');
    const bystander = await staffWith([]);
    const res = await send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`);
    expect([res.status, res.body]).toEqual([HttpStatus.OK, { revokedCount: 2 }]);
    expect(await liveSessions(target.id)).toBe(0);
    expect((await me(bystander)).status).toBe(HttpStatus.OK);
    const again = await send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`, { reason: 'lost laptop' });
    expect([again.status, again.body]).toEqual([HttpStatus.OK, { revokedCount: 0 }]);
    expect((await send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`, { reason: '' })).status).toBe(HttpStatus.BAD_REQUEST);
    expect(await audit(target.id)).toEqual([
      expect.objectContaining({ action: 'staff.sessions.revoke_all', targetType: 'staff_user', reason: null, after: { revokedCount: 2 } }),
      expect.objectContaining({ action: 'staff.sessions.revoke_all', reason: 'lost laptop', after: { revokedCount: 0 } }),
    ]);
  });

  it('keeps a manager off a super admin’s or a higher staff member’s sessions', async () => {
    const m = await manager();
    for (const t of [await superAdmin(), await staffWith([await customRole(['ledger.view'])])]) {
      expect((await send(m, 'delete', `/admin/staff/${t.id}/sessions/${t.sessionId}`)).status).toBe(HttpStatus.FORBIDDEN);
      expect((await send(m, 'post', `/admin/staff/${t.id}/sessions/revoke-all`)).status).toBe(HttpStatus.FORBIDDEN);
      expect((await me(t)).status).toBe(HttpStatus.OK);
      expect(await audit(t.id)).toEqual([]);
    }
  });

  it('replays a retried kill, and is 422 for the same key on a different request', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    const key = randomUUID();
    const path = `/admin/staff/${target.id}/sessions/${target.sessionId}`;
    expect((await send(sa, 'delete', path, undefined, key)).status).toBe(HttpStatus.NO_CONTENT);
    expect((await send(sa, 'delete', path, undefined, key)).status).toBe(HttpStatus.NO_CONTENT);
    const all = randomUUID();
    const first = await send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`, { reason: 'a' }, all);
    const replay = await send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`, { reason: 'a' }, all);
    expect([replay.status, replay.body]).toEqual([HttpStatus.OK, first.body]);
    expect((await send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`, { reason: 'b' }, all)).status).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((await audit(target.id)).map((r) => r.action)).toEqual(['staff.session.revoke', 'staff.sessions.revoke_all']);
  });
});

describe('races', () => {
  const ROUNDS = 5;
  beforeAll(() => Promise.all(Array.from({ length: 6 }, () => sql('SELECT 1'))));
  const levelOne = (queries: string[]) => queries.filter((q) => /FROM staff_users .*FOR NO KEY UPDATE/.test(q));

  // Each locks both accounts in one id-ordered statement: the loser waits, then finds its own account disabled
  it('lets one of two super admins disabling each other win, without a deadlock, leaving one active', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      // Only these two are active super admins: the race decides the global floor, not just this pair
      await sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE is_super_admin AND status = 'active'`);
      const [s1, s2] = [await superAdmin(), await superAdmin()];
      expect(await effectiveSuperAdmins()).toBe(2);
      const { result: res, queries } = await capturingSql(async () => {
        // EXCLUSIVE lets the guards' reads through and holds the row locks
        await using gate = await lockTable(db(), 'staff_users', 'EXCLUSIVE');
        const racing = [
          [s1, s2],
          [s2, s1],
        ].map(([actor, target]) => send(actor, 'post', `/admin/staff/${target.id}/disable`, { reason: 'r' }).then((r) => r));
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      });
      expect(res.map((r) => r.status).sort()).toEqual([HttpStatus.OK, HttpStatus.UNAUTHORIZED]);
      expect([(await account(s1.id)).status, (await account(s2.id)).status].sort()).toEqual(['active', 'disabled']);
      expect(await effectiveSuperAdmins()).toBe(1);
      expect(levelOne(queries)).toHaveLength(2);
      for (const q of levelOne(queries)) expect(q).toContain('ORDER BY id FOR NO KEY UPDATE');
    }
  });

  it('applies crossed role edits (A edits B, B edits A) one after the other, without a deadlock', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = [await superAdmin(), await superAdmin()];
      const [ra, rb] = [await customRole(['users.view']), await customRole(['drivers.view'])];
      const superAdminRole = await roleId('super_admin');
      const { result: res, queries } = await capturingSql(async () => {
        await using gate = await lockTable(db(), 'staff_users', 'EXCLUSIVE');
        const racing = [
          [a, b, rb],
          [b, a, ra],
        ].map(([actor, target, r]) =>
          send(actor as Staff, 'put', `/admin/staff/${(target as Staff).id}/roles`, { roleIds: [superAdminRole, r], reason: 'r' }).then((x) => x),
        );
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      });
      expect(res.map((r) => r.status)).toEqual([HttpStatus.OK, HttpStatus.OK]);
      expect((await assignments(a.id)).map((r) => r.roleId)).toEqual(sorted([superAdminRole, ra]));
      expect((await assignments(b.id)).map((r) => r.roleId)).toEqual(sorted([superAdminRole, rb]));
      expect(levelOne(queries)).toHaveLength(2);
      for (const q of levelOne(queries)) expect(q).toContain('ORDER BY id FOR NO KEY UPDATE');
    }
  });

  // Each refuses a user another staff member holds now, before its UPDATE: two crossed UPDATEs would each wait on the
  // other's unique-index entry (a deadlock, 500)
  it('refuses two crossed link swaps (A: X to Y, B: Y to X) with 409, without a deadlock', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const [s1, s2] = [await superAdmin(), await superAdmin()];
      const [a, b] = [await staffWith([]), await staffWith([])];
      const [x, y] = [await appUser(), await appUser()];
      await link(a.id, x);
      await link(b.id, y);
      const { result: res, queries } = await capturingSql(async () => {
        await using gate = await lockTable(db(), 'staff_users', 'EXCLUSIVE');
        const racing = [
          send(s1, 'patch', `/admin/staff/${a.id}/linked-user`, { linkedUserId: y }).then((r) => r),
          send(s2, 'patch', `/admin/staff/${b.id}/linked-user`, { linkedUserId: x }).then((r) => r),
        ];
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      });
      expect(res.map((r) => r.status)).toEqual([HttpStatus.CONFLICT, HttpStatus.CONFLICT]);
      // Refused by the read, never by the index: neither UPDATE ran
      expect(queries.filter((q) => /UPDATE staff_users SET linked_user_id/.test(q))).toEqual([]);
      expect([(await account(a.id)).linkedUserId, (await account(b.id)).linkedUserId]).toEqual([x, y]);
      expect([...(await audit(a.id)), ...(await audit(b.id))]).toEqual([]);
    }
  });

  // Both pass the read and queue at the UPDATE: the users gate holds the first one's FK check, and the second waits on
  // its unique-index entry, then fails with 23505
  it('links a free app user to one of two staff members claiming it at once', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const [s1, s2] = [await superAdmin(), await superAdmin()];
      const [a, b] = [await staffWith([]), await staffWith([])];
      const user = await appUser();
      const res = await (async () => {
        await using gate = await lockTable(db(), 'users', 'EXCLUSIVE');
        const racing = [
          send(s1, 'patch', `/admin/staff/${a.id}/linked-user`, { linkedUserId: user }).then((r) => r),
          send(s2, 'patch', `/admin/staff/${b.id}/linked-user`, { linkedUserId: user }).then((r) => r),
        ];
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      })();
      expect(res.map((r) => r.status).sort()).toEqual([HttpStatus.OK, HttpStatus.CONFLICT]);
      expect(await sql('SELECT count(*)::int AS n FROM staff_users WHERE linked_user_id = $1', [user])).toEqual([{ n: 1 }]);
      expect((await audit(a.id)).length + (await audit(b.id)).length).toBe(1);
    }
  });

  it('disables a target once when two super admins race for it', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const [s1, s2] = [await superAdmin(), await superAdmin()];
      const target = await staffWith([]);
      const res = await (async () => {
        await using gate = await lockTable(db(), 'staff_users', 'EXCLUSIVE');
        const racing = [s1, s2].map((s) => send(s, 'post', `/admin/staff/${target.id}/disable`, { reason: 'r' }).then((r) => r));
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      })();
      expect(res.map((r) => r.status).sort()).toEqual([HttpStatus.OK, HttpStatus.CONFLICT]);
      expect((await audit(target.id)).map((r) => r.action)).toEqual(['staff.disable']);
    }
  });

  it('ends sessions on an admin revoke-all and a self logout-all together, without a deadlock', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const sa = await superAdmin();
      const target = await staffWith([]);
      const others: string[] = [];
      // The first held session sorts before any gen_random_uuid() (version nibble 0 < 4): both bulk revokes, locking in id
      // order, wait on it before they reach the cookie's session, which the logout-all guard still has to slide
      const firstId = `00000000-0000-0000-0000-${String(round + 1).padStart(12, '0')}`;
      for (let i = 0; i < 6; i++) others.push((await sessionFor(target.id, '', i === 0 ? firstId : undefined)).sessionId);
      const { result: res, queries } = await capturingSql(async () => {
        let racing!: Promise<request.Response>[];
        // Holds the target's other sessions; its own cookie's session stays free for its guard
        await inTx(async (qr) => {
          await qr.query('SELECT 1 FROM staff_sessions WHERE id = ANY($1::uuid[]) FOR UPDATE', [others]);
          racing = [
            send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`).then((r) => r),
            send(target, 'post', '/admin/auth/logout-all').then((r) => r),
          ];
          await blocked(racing, 2, '%UPDATE staff_sessions s SET revoked_at%');
        });
        return Promise.all(racing);
      });
      expect(res.map((r) => r.status)).toEqual([HttpStatus.OK, HttpStatus.NO_CONTENT]);
      expect(await liveSessions(target.id)).toBe(0);
      const revokes = queries.filter((q) => /UPDATE staff_sessions s SET revoked_at/.test(q));
      expect(revokes).toHaveLength(2);
      for (const q of revokes) expect(q).toContain('ORDER BY id FOR UPDATE');
    }
  });
});

describe('authority checked after the locks', () => {
  it('refuses a PATCH /admin/roles queued behind a PUT that removes the actor’s roles.manage', async () => {
    const sa = await superAdmin();
    const managerRole = await customRole(['roles.manage', 'users.view']);
    const roleManager = await staffWith([managerRole]);
    const edited = await customRole(['users.view']);
    const next = await customRole(['users.view']);
    const pending: Promise<request.Response>[] = [];
    await inTx(async (qr) => {
      // Holds the PUT at its role lock, after it locked the manager's account
      await qr.query('SELECT 1 FROM staff_roles WHERE id = $1 FOR UPDATE', [next]);
      pending.push(send(sa, 'put', `/admin/staff/${roleManager.id}/roles`, { roleIds: [next], reason: 'r' }).then((r) => r));
      await blocked(pending, 1);
      pending.push(send(roleManager, 'patch', `/admin/roles/${edited}`, { name: 'Taken', reason: 'r' }).then((r) => r));
      await blocked(pending, 2);
    });
    const [put, patch] = await Promise.all(pending);
    expect([put.status, patch.status]).toEqual([HttpStatus.OK, HttpStatus.FORBIDDEN]);
    expect(await sql('SELECT name FROM staff_roles WHERE id = $1', [edited])).toEqual([{ name: 'Probe' }]);
  });

  it('refuses a write whose staff.manage, or staff.view on one answering with the account, was revoked while it waited for the role lock', async () => {
    const disable = (id: string) => sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [id]);
    // Each would succeed without the lost permission's check: enable meets a disabled target, linked-user a free app user
    for (const [lost, method, action, body, prepare] of [
      ['staff.manage', 'post', 'disable', { reason: 'r' }, undefined],
      ['staff.view', 'post', 'disable', { reason: 'r' }, undefined],
      ['staff.view', 'post', 'enable', {}, disable],
      ['staff.view', 'put', 'roles', { roleIds: [], reason: 'r' }, undefined],
      ['staff.view', 'patch', 'linked-user', { linkedUserId: await appUser() }, undefined],
    ] as const) {
      const own = await customRole(['staff.view', 'staff.manage', 'users.view']);
      const m = await staffWith([own]);
      const tgtRole = await customRole(['users.view']);
      const target = await staffWith([tgtRole]);
      await prepare?.(target.id);
      const before = await account(target.id);
      let pending!: Promise<request.Response>;
      await inTx(async (qr) => {
        await qr.query('SELECT 1 FROM staff_roles WHERE id = $1 FOR UPDATE', [own]);
        pending = send(m, method, `/admin/staff/${target.id}/${action}`, body).then((r) => r);
        await blocked([pending], 1);
        await qr.query('DELETE FROM staff_role_permissions WHERE role_id = $1 AND permission = $2', [own, lost]);
      });
      expect([lost, action, (await pending).status]).toEqual([lost, action, HttpStatus.FORBIDDEN]);
      expect(await account(target.id)).toEqual(before);
      expect((await assignments(target.id)).map((a) => a.roleId)).toEqual([tgtRole]);
      expect(await audit(target.id)).toEqual([]);
    }
  });

  it('refuses a write whose actor was disabled, or lost staff.manage, while it waited for the account lock', async () => {
    for (const [revoke, status] of [
      [(qr: QueryRunner, id: string) => qr.query(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [id]), HttpStatus.UNAUTHORIZED],
      [(qr: QueryRunner, id: string) => qr.query('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [id]), HttpStatus.FORBIDDEN],
    ] as const) {
      const m = await manager();
      const target = await staffWith([await customRole(['users.view'])]);
      let pending!: Promise<request.Response>;
      await inTx(async (qr) => {
        await qr.query('SELECT 1 FROM staff_users WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE', [[m.id, target.id]]);
        pending = send(m, 'post', `/admin/staff/${target.id}/sessions/revoke-all`).then((r) => r);
        await blocked([pending], 1);
        await revoke(qr, m.id);
      });
      expect((await pending).status).toBe(status);
      expect(await liveSessions(target.id)).toBe(1);
      expect(await audit(target.id)).toEqual([]);
    }
  });

  it('leaves no live session from a login that lands while the account is being disabled', async () => {
    const sa = await superAdmin();
    const held = await customRole(['users.view']);
    const target = await staffWith([held]);
    await sql(`INSERT INTO staff_credentials (staff_user_id, password_hash) VALUES ($1, 'x')`, [target.id]);
    const [{ email, passwordUpdatedAt }] = await sql<{ email: string; passwordUpdatedAt: string }[]>(
      `SELECT u.email, c.password_updated_at::text AS "passwordUpdatedAt" FROM staff_users u JOIN staff_credentials c ON c.staff_user_id = u.id WHERE u.id = $1`,
      [target.id],
    );
    const pending: Promise<unknown>[] = [];
    await inTx(async (qr) => {
      // Holds the disable at its role lock, after it locked the target's account
      await qr.query('SELECT 1 FROM staff_roles WHERE id = $1 FOR UPDATE', [held]);
      pending.push(send(sa, 'post', `/admin/staff/${target.id}/disable`, { reason: 'r' }).then((r) => r));
      await blocked(pending, 1);
      pending.push(
        app.get(StaffAuthRepository).createSessionIfEligible({
          staffUserId: target.id,
          expectedEmail: email,
          expectedPasswordUpdatedAt: passwordUpdatedAt,
          tokenHash: randomUUID(),
          csrfToken: 'c',
          ip: undefined,
          userAgent: undefined,
        }),
      );
      await blocked(pending, 2);
    });
    const [disabled, created] = (await Promise.all(pending)) as [request.Response, unknown];
    expect([disabled.status, created]).toEqual([HttpStatus.OK, null]);
    expect(await liveSessions(target.id)).toBe(0);
  });

  // A role created with assigners adds to those roles' outbound delegations (invitableRoleIds): the staff write must
  // read the actor and the target either both before it or both after, or it sees a delegation on one side only (403)
  it('waits for a role create that adds delegations to the actor’s and the target’s roles, and reads both after it', async () => {
    const sa = await superAdmin();
    const mgrRole = await customRole(['staff.manage', 'staff.invite', 'users.view']);
    const tgtRole = await customRole(['users.view']);
    const m = await staffWith([mgrRole]);
    const t = await staffWith([tgtRole]);
    const { result: res, queries } = await capturingSql(async () => {
      const pending: Promise<request.Response>[] = [];
      await inTx(async (qr) => {
        // Holds the create at its delegation INSERT, after its role lock; reads still pass
        await qr.query('LOCK TABLE staff_role_assignable_by IN EXCLUSIVE MODE');
        const body = { slug: slug(), name: 'Delegated', permissions: [], assignableByRoleIds: [mgrRole, tgtRole], reason: 'r' };
        pending.push(send(sa, 'post', '/admin/roles', body).then((r) => r));
        await blocked(pending, 1);
        pending.push(send(m, 'post', `/admin/staff/${t.id}/sessions/revoke-all`).then((r) => r));
        await blocked(pending, 2);
      });
      return Promise.all(pending);
    });
    expect(res.map((r) => r.status)).toEqual([HttpStatus.CREATED, HttpStatus.OK]);
    expect(res[1].body).toEqual({ revokedCount: 1 });
    expect(await liveSessions(t.id)).toBe(0);
    expect(queries.filter((q) => /FROM staff_roles .*ORDER BY id FOR UPDATE/.test(q))).toHaveLength(1);
  });

  it('revokes a session whose login took the account lock first', async () => {
    const sa = await superAdmin();
    const target = await staffWith([]);
    await sql(`INSERT INTO staff_credentials (staff_user_id, password_hash) VALUES ($1, 'x')`, [target.id]);
    const [{ email, passwordUpdatedAt }] = await sql<{ email: string; passwordUpdatedAt: string }[]>(
      `SELECT u.email, c.password_updated_at::text AS "passwordUpdatedAt" FROM staff_users u JOIN staff_credentials c ON c.staff_user_id = u.id WHERE u.id = $1`,
      [target.id],
    );
    const pending: Promise<unknown>[] = [];
    await inTx(async (qr) => {
      // Holds the login at its credentials reset, after it took FOR SHARE on the account
      await qr.query('SELECT 1 FROM staff_credentials WHERE staff_user_id = $1 FOR UPDATE', [target.id]);
      pending.push(
        app.get(StaffAuthRepository).createSessionIfEligible({
          staffUserId: target.id,
          expectedEmail: email,
          expectedPasswordUpdatedAt: passwordUpdatedAt,
          tokenHash: randomUUID(),
          csrfToken: 'c',
          ip: undefined,
          userAgent: undefined,
        }),
      );
      await blocked(pending, 1);
      pending.push(send(sa, 'post', `/admin/staff/${target.id}/sessions/revoke-all`).then((r) => r));
      await blocked(pending, 2);
    });
    const [created, revoked] = (await Promise.all(pending)) as [{ sessionId: string } | null, request.Response];
    expect(created).toMatchObject({ sessionId: expect.any(String) as string });
    expect(revoked.status).toBe(HttpStatus.OK);
    expect((revoked.body as { revokedCount: number }).revokedCount).toBeGreaterThanOrEqual(2); // its cookie's and the new one
    expect(await liveSessions(target.id)).toBe(0);
  });
});
