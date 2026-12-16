import { randomBytes, randomUUID } from 'node:crypto';
import { Controller, Get, HttpStatus, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource, EntityManager, type QueryRunner } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { AdminRoute, RequireAnyPermission, RequirePermission } from '../src/admin/admin.decorators';
import { createSuperAdmin } from '../src/admin/create-super-admin';
import { hashSessionToken } from '../src/admin/staff-auth.service';
import { bootApp, signIn } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';

@AdminRoute()
@Controller('admin/any-probe')
class AnyProbeController {
  @Get('open')
  open(): string {
    return 'ok';
  }

  @Get('any')
  @RequireAnyPermission('staff.view', 'roles.manage')
  any(): string {
    return 'ok';
  }

  // Both marks: every one of the first, and at least one of the second
  @Get('both')
  @RequirePermission('audit.view')
  @RequireAnyPermission('staff.view', 'roles.manage')
  both(): string {
    return 'ok';
  }
}

type Staff = { id: string; cookie: string; csrf: string };

let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const get = (path: string, s: Staff) => http().get(path).set('cookie', s.cookie);
const send = (s: Staff, method: 'post' | 'patch' | 'delete', path: string, body?: object) =>
  http()[method](path).set('cookie', s.cookie).set('x-csrf-token', s.csrf).send(body);

const slug = () => `r_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

// A live session straight in the table: no login round trip, so this suite never touches the login rate limits
async function sessionFor(staffUserId: string): Promise<Staff> {
  const raw = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  await sql(`INSERT INTO staff_sessions (staff_user_id, token_hash, csrf_token, expires_at) VALUES ($1, $2, $3, now() + interval '8 hours')`, [
    staffUserId,
    hashSessionToken(raw),
    csrf,
  ]);
  return { id: staffUserId, cookie: `lern_staff=${raw}`, csrf };
}

async function superAdmin(): Promise<Staff> {
  const { id } = await createSuperAdmin(db(), { email: `sa-${randomUUID()}@lern.example`, displayName: 'SA', password: 'correct horse battery' });
  return sessionFor(id);
}

async function staffWith(roleIds: string[]): Promise<Staff> {
  const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_users (email, display_name) VALUES ($1, 'Staff') RETURNING id`, [
    `staff-${randomUUID()}@lern.example`,
  ]);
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

const audit = (targetId: string) =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id AS "staffUserId", action, permission, target_type AS "targetType", target_id AS "targetId", reason, ip, before, after
     FROM admin_audit_log WHERE target_id = $1 ORDER BY id`,
    [targetId],
  );
const auditBy = async (staffUserId: string) =>
  (await sql<{ n: number }[]>('SELECT count(*)::int AS n FROM admin_audit_log WHERE staff_user_id = $1', [staffUserId]))[0].n;
const roleExists = async (s: string) => (await sql<unknown[]>('SELECT 1 FROM staff_roles WHERE slug = $1', [s])).length === 1;
const sorted = (ids: string[]) => [...ids].sort();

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

// Waits until `n` statements wait on a lock (counted from another connection); fails if the request answers first,
// which means it never waited for the lock it should take
async function blocked(pending: Promise<request.Response>, n = 1): Promise<void> {
  let done: number | undefined;
  void pending.then((r) => (done = r.status));
  for (const end = Date.now() + 10_000; ; ) {
    if (done !== undefined) throw new Error(`answered ${done} without waiting for the lock`);
    const [{ waiting }] = await sql<{ waiting: number }[]>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (waiting === n) return;
    if (Date.now() > end) throw new Error(`not all ${n} requests blocked (${waiting})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Records the SQL role writes send through their transaction's EntityManager
async function capturingSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  const spy = jest.spyOn(EntityManager.prototype, 'query');
  try {
    const result = await fn();
    return { result, queries: spy.mock.calls.map(([q]) => q.replace(/\s+/g, ' ')) };
  } finally {
    spy.mockRestore();
  }
}

beforeAll(async () => {
  // Own database: the race gates count lock waiters database-wide, and the audit search reads the whole log
  app = await (
    await bootApp({ controllers: [AnyProbeController] }, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' })
  ).init();
});
afterAll(() => app.close());

describe('guard', () => {
  it('is 401 without a staff session, rider bearer token included', async () => {
    const rider = await signIn(app);
    for (const path of ['/admin/roles', `/admin/roles/${randomUUID()}`, '/admin/audit-logs']) {
      const res = await http().get(path);
      expect([res.status, res.headers['cache-control']]).toEqual([HttpStatus.UNAUTHORIZED, 'no-store']);
      expect((await http().get(path).set(rider.auth)).status).toBe(HttpStatus.UNAUTHORIZED);
    }
    const s = slug();
    const body = { slug: s, name: 'x', permissions: [], reason: 'r' };
    expect((await http().post('/admin/roles').set(rider.auth).send(body)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect(await roleExists(s)).toBe(false);
  });

  it('is 403 on a write without the session’s CSRF token, and writes nothing', async () => {
    const sa = await superAdmin();
    const s = slug();
    const body = { slug: s, name: 'x', permissions: [], reason: 'r' };
    const missing = await http().post('/admin/roles').set('cookie', sa.cookie).send(body);
    expect([missing.status, missing.headers['cache-control']]).toEqual([HttpStatus.FORBIDDEN, 'no-store']);
    expect((await http().post('/admin/roles').set('cookie', sa.cookie).set('x-csrf-token', 'wrong').send(body)).status).toBe(
      HttpStatus.FORBIDDEN,
    );
    expect(await roleExists(s)).toBe(false);
    expect(await auditBy(sa.id)).toBe(0);
  });

  it('lists roles for any one of staff.view, staff.invite or roles.manage', async () => {
    for (const p of ['staff.view', 'staff.invite', 'roles.manage']) {
      expect((await get('/admin/roles', await staffWithPerms(p))).status).toBe(HttpStatus.OK);
    }
    expect((await get('/admin/roles', await staffWith([await roleId('onboarding')]))).status).toBe(HttpStatus.OK);
    const refused = await get('/admin/roles', await staffWithPerms('rides.view'));
    expect([refused.status, refused.headers['cache-control']]).toEqual([HttpStatus.FORBIDDEN, 'no-store']);
    expect((await get(`/admin/roles/${randomUUID()}`, await staffWithPerms('rides.view'))).status).toBe(HttpStatus.FORBIDDEN);
  });

  it('needs every @RequirePermission and one @RequireAnyPermission when both are on a route', async () => {
    expect((await get('/admin/any-probe/any', await staffWithPerms('roles.manage'))).status).toBe(HttpStatus.OK);
    expect((await get('/admin/any-probe/any', await staffWithPerms('audit.view'))).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get('/admin/any-probe/both', await staffWithPerms('audit.view'))).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get('/admin/any-probe/both', await staffWithPerms('staff.view'))).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get('/admin/any-probe/both', await staffWithPerms('audit.view', 'roles.manage'))).status).toBe(HttpStatus.OK);
  });

  it('still refuses an unannotated @AdminRoute() to the super admin', async () => {
    expect((await get('/admin/any-probe/open', await superAdmin())).status).toBe(HttpStatus.FORBIDDEN);
  });

  it('keeps writes to roles.manage and the audit log to audit.view', async () => {
    const viewer = await staffWithPerms('staff.view', 'staff.invite', 'staff.manage');
    const s = slug();
    expect((await send(viewer, 'post', '/admin/roles', { slug: s, name: 'x', permissions: [], reason: 'r' })).status).toBe(
      HttpStatus.FORBIDDEN,
    );
    const target = await customRole([]);
    expect((await send(viewer, 'patch', `/admin/roles/${target}`, { name: 'y', reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(viewer, 'delete', `/admin/roles/${target}`, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect(await roleExists(s)).toBe(false);
    const noAudit = await get('/admin/audit-logs', viewer);
    expect([noAudit.status, noAudit.headers['cache-control']]).toEqual([HttpStatus.FORBIDDEN, 'no-store']);
    expect((await get('/admin/audit-logs', await staffWithPerms('roles.manage'))).status).toBe(HttpStatus.FORBIDDEN);
    const auditor = await staffWithPerms('audit.view');
    const res = await get('/admin/audit-logs', auditor);
    expect(res.status).toBe(HttpStatus.OK);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('role CRUD', () => {
  it('creates, reads, edits and deletes a role, auditing each write with who, why, where, before and after', async () => {
    const sa = await superAdmin();
    const onboarding = await roleId('onboarding');
    const s = slug();
    const created = await send(sa, 'post', '/admin/roles', {
      slug: s,
      name: '  Night desk ',
      description: 'Late shift',
      permissions: ['users.view', 'drivers.view'],
      assignableByRoleIds: [onboarding],
      reason: ' new team ',
    });
    expect(created.status).toBe(HttpStatus.CREATED);
    expect(created.headers['cache-control']).toBe('no-store');
    const id = (created.body as { id: string }).id;
    const detail = {
      id,
      slug: s,
      name: 'Night desk',
      description: 'Late shift',
      isSystem: false,
      permissions: ['drivers.view', 'users.view'],
      assignableByRoleIds: [onboarding],
      assignedStaffCount: 0,
      createdAt: expect.any(String) as string,
      updatedAt: expect.any(String) as string,
    };
    expect(created.body).toEqual(detail);
    const snapshot = { id, slug: s, name: 'Night desk', description: 'Late shift', isSystem: false, permissions: ['drivers.view', 'users.view'], assignableByRoleIds: [onboarding], invitableRoleIds: [] };
    const common = { staffUserId: sa.id, permission: 'roles.manage', targetType: 'staff_role', targetId: id, ip: expect.stringMatching(/127\.0\.0\.1/) as string };
    expect(await audit(id)).toEqual([{ ...common, action: 'role.create', reason: 'new team', before: null, after: snapshot }]);

    const one = await get(`/admin/roles/${id}`, sa);
    expect(one.status).toBe(HttpStatus.OK);
    expect(one.headers['cache-control']).toBe('no-store');
    expect(one.body).toEqual(detail);
    expect((await get(`/admin/roles/${id.toUpperCase()}`, sa)).body).toEqual(detail);
    await staffWith([id]);
    expect((await get(`/admin/roles/${id}`, sa)).body).toMatchObject({ assignedStaffCount: 1 });

    const list = await get('/admin/roles', sa);
    expect(list.status).toBe(HttpStatus.OK);
    expect(list.headers['cache-control']).toBe('no-store');
    const items = (list.body as { items: { slug: string; isSystem: boolean }[] }).items;
    expect(items[0]).toMatchObject({ slug: 'super_admin', isSystem: true });
    expect(items.slice(1).map((r) => r.slug)).toEqual(sorted(items.slice(1).map((r) => r.slug)));
    expect(items.find((r) => r.slug === s)).toMatchObject({ ...detail, assignedStaffCount: 1 });

    const other = await customRole([]);
    const patched = await send(sa, 'patch', `/admin/roles/${id}`, {
      name: 'Night desk 2',
      permissions: ['users.view'],
      assignableByRoleIds: [other, onboarding],
      reason: 'narrow it',
    });
    expect(patched.status).toBe(HttpStatus.OK);
    expect(patched.headers['cache-control']).toBe('no-store');
    expect(patched.body).toMatchObject({ name: 'Night desk 2', description: 'Late shift', permissions: ['users.view'], assignableByRoleIds: sorted([other, onboarding]) });
    const patchedSnapshot = { ...snapshot, name: 'Night desk 2', permissions: ['users.view'], assignableByRoleIds: sorted([other, onboarding]) };
    expect((await audit(id))[1]).toEqual({ ...common, action: 'role.update', reason: 'narrow it', before: snapshot, after: patchedSnapshot });

    // Held by a staff member: RESTRICT keeps it, and the refused delete leaves no audit line
    expect((await send(sa, 'delete', `/admin/roles/${id}`, { reason: 'gone' })).status).toBe(HttpStatus.CONFLICT);
    await sql('DELETE FROM staff_role_assignments WHERE role_id = $1', [id]);
    expect(await audit(id)).toHaveLength(2);

    const deleted = await send(sa, 'delete', `/admin/roles/${id}`, { reason: 'gone' });
    expect(deleted.status).toBe(HttpStatus.NO_CONTENT);
    expect(deleted.headers['cache-control']).toBe('no-store');
    expect((await get(`/admin/roles/${id}`, sa)).status).toBe(HttpStatus.NOT_FOUND);
    expect((await audit(id))[2]).toEqual({ ...common, action: 'role.delete', reason: 'gone', before: patchedSnapshot, after: null });
  });

  it('is 400 without a written reason, and writes nothing', async () => {
    const sa = await superAdmin();
    const target = await customRole(['users.view']);
    for (const reason of [undefined, '', '   ', 'a\0b', 'x'.repeat(1001)]) {
      const s = slug();
      expect((await send(sa, 'post', '/admin/roles', { slug: s, name: 'x', permissions: [], reason })).status).toBe(HttpStatus.BAD_REQUEST);
      expect(await roleExists(s)).toBe(false);
      expect((await send(sa, 'patch', `/admin/roles/${target}`, { name: 'changed', reason })).status).toBe(HttpStatus.BAD_REQUEST);
      expect((await send(sa, 'delete', `/admin/roles/${target}`, { reason })).status).toBe(HttpStatus.BAD_REQUEST);
    }
    expect((await send(sa, 'patch', `/admin/roles/${target}`, { reason: 'nothing to change' })).status).toBe(HttpStatus.BAD_REQUEST);
    expect(await sql('SELECT name FROM staff_roles WHERE id = $1', [target])).toEqual([{ name: 'Probe' }]);
    expect(await auditBy(sa.id)).toBe(0);
  });

  it('is 409 for a slug already taken, 400 for a bad id and 404 for an unknown one', async () => {
    const sa = await superAdmin();
    const s = slug();
    expect((await send(sa, 'post', '/admin/roles', { slug: s, name: 'x', permissions: [], reason: 'r' })).status).toBe(HttpStatus.CREATED);
    expect((await send(sa, 'post', '/admin/roles', { slug: s, name: 'y', permissions: [], reason: 'r' })).status).toBe(HttpStatus.CONFLICT);
    const other = await customRole([]);
    expect((await send(sa, 'patch', `/admin/roles/${other}`, { slug: s, reason: 'r' })).status).toBe(HttpStatus.CONFLICT);
    expect(await audit(other)).toEqual([]);

    expect((await get('/admin/roles/not-a-uuid', sa)).status).toBe(HttpStatus.BAD_REQUEST);
    expect((await send(sa, 'patch', '/admin/roles/not-a-uuid', { name: 'x', reason: 'r' })).status).toBe(HttpStatus.BAD_REQUEST);
    expect((await send(sa, 'delete', '/admin/roles/not-a-uuid', { reason: 'r' })).status).toBe(HttpStatus.BAD_REQUEST);
    const missing = randomUUID();
    expect((await get(`/admin/roles/${missing}`, sa)).status).toBe(HttpStatus.NOT_FOUND);
    expect((await send(sa, 'patch', `/admin/roles/${missing}`, { name: 'x', reason: 'r' })).status).toBe(HttpStatus.NOT_FOUND);
    expect((await send(sa, 'delete', `/admin/roles/${missing}`, { reason: 'r' })).status).toBe(HttpStatus.NOT_FOUND);
  });

  it('is 400 when assignableByRoleIds names an unknown role, the super_admin role or one role twice', async () => {
    const sa = await superAdmin();
    const superAdminRole = await roleId('super_admin');
    const target = await customRole([]);
    const known = await customRole([]);
    for (const ids of [[randomUUID()], [superAdminRole], [known, known], [known, known.toUpperCase()]]) {
      const s = slug();
      expect((await send(sa, 'post', '/admin/roles', { slug: s, name: 'x', permissions: [], assignableByRoleIds: ids, reason: 'r' })).status).toBe(
        HttpStatus.BAD_REQUEST,
      );
      expect(await roleExists(s)).toBe(false);
      expect((await send(sa, 'patch', `/admin/roles/${target}`, { assignableByRoleIds: ids, reason: 'r' })).status).toBe(HttpStatus.BAD_REQUEST);
    }
    expect(await sql('SELECT 1 FROM staff_role_assignable_by WHERE role_id = $1', [target])).toEqual([]);
    expect(await auditBy(sa.id)).toBe(0);
  });

  it('never creates, edits, renames into or deletes super_admin', async () => {
    const sa = await superAdmin();
    const superAdminRole = await roleId('super_admin');
    expect((await send(sa, 'post', '/admin/roles', { slug: 'super_admin', name: 'x', permissions: [], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(sa, 'patch', `/admin/roles/${superAdminRole}`, { name: 'Boss', reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(sa, 'delete', `/admin/roles/${superAdminRole}`, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    const target = await customRole([]);
    expect((await send(sa, 'patch', `/admin/roles/${target}`, { slug: 'super_admin', reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect(await sql(`SELECT name FROM staff_roles WHERE slug = 'super_admin'`)).toEqual([{ name: 'Super admin' }]);
    expect(await auditBy(sa.id)).toBe(0);
  });
});

describe('non-escalation', () => {
  it('lets a role manager create, edit and delete roles within their own permissions', async () => {
    const manager = await staffWithPerms('users.view', 'users.note', 'roles.manage');
    const created = await send(manager, 'post', '/admin/roles', { slug: slug(), name: 'Notes', permissions: ['users.view'], reason: 'r' });
    expect(created.status).toBe(HttpStatus.CREATED);
    const id = (created.body as { id: string }).id;
    expect((await send(manager, 'patch', `/admin/roles/${id}`, { permissions: ['users.view', 'users.note'], reason: 'r' })).status).toBe(HttpStatus.OK);
    expect((await send(manager, 'delete', `/admin/roles/${id}`, { reason: 'r' })).status).toBe(HttpStatus.NO_CONTENT);
    expect((await audit(id)).map((a) => a.action)).toEqual(['role.create', 'role.update', 'role.delete']);
  });

  it('is 403 for granting a permission the manager lacks, or touching a role that holds one', async () => {
    const manager = await staffWithPerms('users.view', 'roles.manage');
    const s = slug();
    expect((await send(manager, 'post', '/admin/roles', { slug: s, name: 'x', permissions: ['drivers.ban'], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect(await roleExists(s)).toBe(false);
    const own = await customRole(['users.view']);
    expect((await send(manager, 'patch', `/admin/roles/${own}`, { permissions: ['users.view', 'drivers.ban'], reason: 'r' })).status).toBe(
      HttpStatus.FORBIDDEN,
    );
    const higher = await customRole(['users.view', 'drivers.ban']);
    expect((await send(manager, 'patch', `/admin/roles/${higher}`, { permissions: ['users.view'], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(manager, 'delete', `/admin/roles/${higher}`, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect(await sql('SELECT permission FROM staff_role_permissions WHERE role_id = $1 ORDER BY permission', [higher])).toHaveLength(2);
    expect(await auditBy(manager.id)).toBe(0);
  });

  it('leaves who may invite into a role to the super admin: set, changed or wiped by a delete', async () => {
    const manager = await staffWithPerms('users.view', 'roles.manage');
    const [a, b] = [await customRole([]), await customRole([])];
    const s = slug();
    expect((await send(manager, 'post', '/admin/roles', { slug: s, name: 'x', permissions: [], assignableByRoleIds: [a], reason: 'r' })).status).toBe(
      HttpStatus.FORBIDDEN,
    );
    expect(await roleExists(s)).toBe(false);
    const delegated = await customRole(['users.view'], [a, b]);
    expect((await send(manager, 'patch', `/admin/roles/${delegated}`, { assignableByRoleIds: [a], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(manager, 'patch', `/admin/roles/${delegated}`, { assignableByRoleIds: [], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(manager, 'delete', `/admin/roles/${delegated}`, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    // The same set in another order is no change
    expect((await send(manager, 'patch', `/admin/roles/${delegated}`, { name: 'Same', assignableByRoleIds: [b, a], reason: 'r' })).status).toBe(
      HttpStatus.OK,
    );
    expect(sorted((await sql<{ id: string }[]>('SELECT assigner_role_id AS id FROM staff_role_assignable_by WHERE role_id = $1', [delegated])).map((r) => r.id))).toEqual(
      sorted([a, b]),
    );
    expect(await audit(delegated)).toHaveLength(1);
  });

  it('keeps a 90-day customer service manager from making a role that sees older rides', async () => {
    const cs = await staffWith([await roleId('customer_service'), await customRole(['roles.manage'])]);
    const s = slug();
    expect((await send(cs, 'post', '/admin/roles', { slug: s, name: 'x', permissions: ['rides.view'], reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect(await roleExists(s)).toBe(false);
    expect((await send(cs, 'post', '/admin/roles', { slug: s, name: 'x', permissions: ['users.view'], reason: 'r' })).status).toBe(HttpStatus.CREATED);
  });

  it('is 403 for touching a role that can invite into roles the manager cannot', async () => {
    const manager = await staffWithPerms('users.view', 'roles.manage');
    const target = await customRole([]);
    const delegator = await customRole(['users.view']);
    await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2)', [target, delegator]);
    expect((await send(manager, 'patch', `/admin/roles/${delegator}`, { name: 'x', reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect((await send(manager, 'delete', `/admin/roles/${delegator}`, { reason: 'r' })).status).toBe(HttpStatus.FORBIDDEN);
    expect(await sql('SELECT 1 FROM staff_role_assignable_by WHERE role_id = $1 AND assigner_role_id = $2', [target, delegator])).toHaveLength(1);
  });
});

describe('delete protection', () => {
  it('is 409, with no audit line, for a role held by staff or named by an invite', async () => {
    const sa = await superAdmin();
    const held = await customRole([]);
    await staffWith([held]);
    const invited = await customRole([]);
    await sql(
      `INSERT INTO staff_invites (email, display_name, role_id, token_hash, invited_by, expires_at)
       VALUES ($1, 'New', $2, $3, $4, now() + interval '1 day')`,
      [`inv-${randomUUID()}@lern.example`, invited, randomUUID(), sa.id],
    );
    for (const id of [held, invited]) {
      expect((await send(sa, 'delete', `/admin/roles/${id}`, { reason: 'r' })).status).toBe(HttpStatus.CONFLICT);
      expect(await sql('SELECT 1 FROM staff_roles WHERE id = $1', [id])).toHaveLength(1);
      expect(await audit(id)).toEqual([]);
    }
  });
});

// concurrency-test skill: the gate holds the racers at Postgres, proves both arrived, then lets them go
describe('races', () => {
  const ROUNDS = 5;
  beforeAll(() => Promise.all(Array.from({ length: 4 }, () => sql('SELECT 1'))));

  it('creates a slug once when two writers race for it', async () => {
    const sa = await superAdmin();
    for (let round = 0; round < ROUNDS; round++) {
      const s = slug();
      const res = await (async () => {
        // SHARE lets the guard's reads through and holds both INSERTs
        await using gate = await lockTable(db(), 'staff_roles', 'SHARE');
        const racing = [0, 1].map((i) => send(sa, 'post', '/admin/roles', { slug: s, name: `n${i}`, permissions: [], reason: 'r' }).then((r) => r));
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      })();
      expect(res.map((r) => r.status).sort()).toEqual([HttpStatus.CREATED, HttpStatus.CONFLICT]);
      const [{ id }] = await sql<{ id: string }[]>('SELECT id FROM staff_roles WHERE slug = $1', [s]);
      expect((await audit(id)).map((a) => a.action)).toEqual(['role.create']);
    }
  });

  // Each PATCH locks its target and the other role: taken in one id order, the crossed edits queue instead of deadlocking
  it('applies crossed assignableByRoleIds edits one after the other, without a deadlock', async () => {
    const sa = await superAdmin();
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = [await customRole([]), await customRole([])];
      const { result: res, queries } = await capturingSql(async () => {
        // EXCLUSIVE lets plain reads through and holds the FOR UPDATE
        await using gate = await lockTable(db(), 'staff_roles', 'EXCLUSIVE');
        const racing = [
          [a, b],
          [b, a],
        ].map(([target, other]) => send(sa, 'patch', `/admin/roles/${target}`, { assignableByRoleIds: [other], reason: 'r' }).then((r) => r));
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      });
      const roleLocks = queries.filter((q) => /FROM staff_roles .*FOR UPDATE/.test(q));
      expect(roleLocks).toHaveLength(2); // one locking statement per request
      for (const q of roleLocks) expect(q).toContain('ORDER BY id FOR UPDATE');
      expect(res.map((r) => r.status)).toEqual([HttpStatus.OK, HttpStatus.OK]);
      expect(await sql('SELECT role_id, assigner_role_id FROM staff_role_assignable_by WHERE role_id = ANY($1::uuid[]) ORDER BY role_id', [sorted([a, b])])).toEqual(
        sorted([a, b]).map((id) => ({ role_id: id, assigner_role_id: id === a ? b : a })),
      );
      // The second edit saw the first one's commit: its role was already an assigner of the other
      const rows = await sql<{ targetId: string; before: { invitableRoleIds: string[]; assignableByRoleIds: string[] } }[]>(
        `SELECT target_id AS "targetId", before FROM admin_audit_log WHERE target_id = ANY($1::text[]) ORDER BY id`,
        [[a, b]],
      );
      expect(rows).toHaveLength(2);
      const [first, second] = rows;
      expect(first.before).toMatchObject({ assignableByRoleIds: [], invitableRoleIds: [] });
      expect(second.before).toMatchObject({ assignableByRoleIds: [], invitableRoleIds: [first.targetId] });
    }
  });
});

// A request that passed the guard with permissions revoked while it waited for its locks: the transaction reloads them
describe('authority checked after the locks', () => {
  it('refuses a PATCH whose permission was revoked while it waited for the role lock', async () => {
    const own = await customRole(['users.view', 'drivers.ban', 'roles.manage']);
    const manager = await staffWith([own]);
    let pending!: Promise<request.Response>;
    await inTx(async (qr) => {
      await qr.query('SELECT 1 FROM staff_roles WHERE id = $1 FOR UPDATE', [own]);
      pending = send(manager, 'patch', `/admin/roles/${own}`, { permissions: ['users.view', 'drivers.ban', 'roles.manage'], reason: 'r' }).then((r) => r);
      await blocked(pending);
      await qr.query(`DELETE FROM staff_role_permissions WHERE role_id = $1 AND permission = 'drivers.ban'`, [own]);
    });
    expect((await pending).status).toBe(HttpStatus.FORBIDDEN);
    expect(await sql(`SELECT 1 FROM staff_role_permissions WHERE role_id = $1 AND permission = 'drivers.ban'`, [own])).toEqual([]);
    expect(await audit(own)).toEqual([]);
  });

  it('refuses a PATCH or DELETE of another role once the actor lost a permission that role holds', async () => {
    const own = await customRole(['users.view', 'drivers.ban', 'roles.manage']);
    const manager = await staffWith([own]);
    const target = await customRole(['users.view', 'drivers.ban']);
    for (const write of [
      () => send(manager, 'patch', `/admin/roles/${target}`, { name: 'Taken', reason: 'r' }),
      () => send(manager, 'delete', `/admin/roles/${target}`, { reason: 'r' }),
    ]) {
      let pending!: Promise<request.Response>;
      await inTx(async (qr) => {
        await qr.query('SELECT 1 FROM staff_roles WHERE id = $1 FOR UPDATE', [own]);
        pending = write().then((r) => r);
        await blocked(pending);
        await qr.query(`DELETE FROM staff_role_permissions WHERE role_id = $1 AND permission = 'drivers.ban'`, [own]);
      });
      expect((await pending).status).toBe(HttpStatus.FORBIDDEN);
      // Restore for the next write
      await sql(`INSERT INTO staff_role_permissions (role_id, permission) VALUES ($1, 'drivers.ban')`, [own]);
    }
    expect(await sql('SELECT name FROM staff_roles WHERE id = $1', [target])).toEqual([{ name: 'Probe' }]);
    expect(await audit(target)).toEqual([]);
  });

  it('refuses a POST granting a permission revoked while it waited for the actor’s role', async () => {
    const own = await customRole(['users.view', 'drivers.ban', 'roles.manage']);
    const manager = await staffWith([own]);
    const s = slug();
    let pending!: Promise<request.Response>;
    await inTx(async (qr) => {
      await qr.query('SELECT 1 FROM staff_roles WHERE id = $1 FOR UPDATE', [own]);
      pending = send(manager, 'post', '/admin/roles', { slug: s, name: 'x', permissions: ['drivers.ban'], reason: 'r' }).then((r) => r);
      await blocked(pending);
      await qr.query(`DELETE FROM staff_role_permissions WHERE role_id = $1 AND permission = 'drivers.ban'`, [own]);
    });
    expect((await pending).status).toBe(HttpStatus.FORBIDDEN);
    expect(await roleExists(s)).toBe(false);
  });

  it('records the target’s outbound delegations as they are at the edit, not as they were before its locks', async () => {
    const sa = await superAdmin();
    const [a, b] = [await customRole([]), await customRole([])];
    await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2)', [b, a]); // a may invite into b
    let pending!: Promise<request.Response>;
    await inTx(async (qr) => {
      await qr.query('SELECT 1 FROM staff_role_assignable_by WHERE role_id = $1 AND assigner_role_id = $2 FOR UPDATE', [b, a]);
      pending = send(sa, 'patch', `/admin/roles/${a}`, { name: 'Renamed', reason: 'r' }).then((r) => r);
      await blocked(pending);
      await qr.query('DELETE FROM staff_role_assignable_by WHERE role_id = $1 AND assigner_role_id = $2', [b, a]);
    });
    expect((await pending).status).toBe(HttpStatus.OK);
    const [row] = await audit(a);
    expect(row).toMatchObject({ before: { invitableRoleIds: [] }, after: { invitableRoleIds: [], name: 'Renamed' } });
  });
});

describe('races between delegated roles', () => {
  const ROUNDS = 5;
  const slugOf = async (id: string) => (await sql<{ slug: string }[]>('SELECT slug FROM staff_roles WHERE id = $1', [id]))[0].slug;
  const raceRenames = async (sa: Staff, renames: [id: string, slug: string][]) => {
    await using gate = await lockTable(db(), 'staff_roles', 'EXCLUSIVE');
    const racing = renames.map(([id, to]) => send(sa, 'patch', `/admin/roles/${id}`, { slug: to, reason: 'r' }).then((r) => r));
    await gate.arrived(renames.length);
    await gate.release();
    return Promise.all(racing);
  };

  // Each rename would wait on the other's unique-index entry: refused up front instead of deadlocking
  it('refuses two renames that swap slugs, without a deadlock', async () => {
    const sa = await superAdmin();
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = [await customRole([]), await customRole([])];
      const [slugA, slugB] = [await slugOf(a), await slugOf(b)];
      const res = await raceRenames(sa, [
        [a, slugB],
        [b, slugA],
      ]);
      expect(res.map((r) => r.status)).toEqual([HttpStatus.CONFLICT, HttpStatus.CONFLICT]);
      expect([await slugOf(a), await slugOf(b)]).toEqual([slugA, slugB]);
      expect([...(await audit(a)), ...(await audit(b))]).toEqual([]);
    }
  });

  it('gives a free slug to one of two renames racing for it', async () => {
    const sa = await superAdmin();
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = [await customRole([]), await customRole([])];
      const free = slug();
      const res = await raceRenames(sa, [
        [a, free],
        [b, free],
      ]);
      expect(res.map((r) => r.status).sort()).toEqual([HttpStatus.OK, HttpStatus.CONFLICT]);
      expect(await sql('SELECT 1 FROM staff_roles WHERE slug = $1', [free])).toHaveLength(1);
      expect((await audit(a)).length + (await audit(b)).length).toBe(1);
    }
  });

  it('deletes two roles that delegate to each other, in parallel, without a deadlock', async () => {
    const sa = await superAdmin();
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = [await customRole([]), await customRole([])];
      await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2), ($2, $1)', [a, b]);
      const { result: res, queries } = await capturingSql(async () => {
        await using gate = await lockTable(db(), 'staff_roles', 'EXCLUSIVE');
        const racing = [a, b].map((id) => send(sa, 'delete', `/admin/roles/${id}`, { reason: 'r' }).then((r) => r));
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      });
      expect(res.map((r) => r.status)).toEqual([HttpStatus.NO_CONTENT, HttpStatus.NO_CONTENT]);
      expect(await sql('SELECT id FROM staff_roles WHERE id = ANY($1::uuid[])', [[a, b]])).toEqual([]);
      expect((await audit(a)).map((r) => r.action)).toEqual(['role.delete']);
      expect((await audit(b)).map((r) => r.action)).toEqual(['role.delete']);
      const delegationLocks = queries.filter((q) => /FROM staff_role_assignable_by .*FOR UPDATE/.test(q));
      expect(delegationLocks).toHaveLength(2);
      for (const q of delegationLocks) expect(q).toContain('ORDER BY role_id, assigner_role_id FOR UPDATE');
    }
  });

  it('keeps a renamed role’s outbound delegations steady while another edit removes one', async () => {
    const sa = await superAdmin();
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = [await customRole([]), await customRole([])];
      await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2)', [b, a]);
      const res = await (async () => {
        await using gate = await lockTable(db(), 'staff_roles', 'EXCLUSIVE');
        const racing = [
          send(sa, 'patch', `/admin/roles/${a}`, { name: 'Renamed', reason: 'r' }).then((r) => r),
          send(sa, 'patch', `/admin/roles/${b}`, { assignableByRoleIds: [], reason: 'r' }).then((r) => r),
        ];
        await gate.arrived(2);
        await gate.release();
        return Promise.all(racing);
      })();
      expect(res.map((r) => r.status)).toEqual([HttpStatus.OK, HttpStatus.OK]);
      const [row] = (await audit(a)) as { before: { invitableRoleIds: string[] }; after: { invitableRoleIds: string[] } }[];
      expect(row.after.invitableRoleIds).toEqual(row.before.invitableRoleIds);
    }
  });
});

describe('audit search', () => {
  type Page = { items: { id: string; staffUserId: string; action: string; createdAt: string }[]; nextCursor: string | null };
  const search = async (s: Staff, query: object) => get(`/admin/audit-logs?${new URLSearchParams(query as Record<string, string>)}`, s);
  const cursor = (c: object) => Buffer.from(JSON.stringify(c)).toString('base64url');

  async function writeEntries(staffUserId: string, entries: { action?: string; targetId?: string; createdAt?: string }[]) {
    for (const e of entries) {
      await sql(
        `INSERT INTO admin_audit_log (staff_user_id, action, permission, target_type, target_id, created_at)
         VALUES ($1, $2, 'drivers.view', 'driver', $3, coalesce($4::timestamptz, now()))`,
        [staffUserId, e.action ?? 'driver.viewed', e.targetId ?? randomUUID(), e.createdAt ?? null],
      );
    }
  }

  it('filters by staff member, target, action, permission and time, joined with who did it', async () => {
    const auditor = await staffWithPerms('audit.view');
    const sa = await superAdmin();
    const created = await send(sa, 'post', '/admin/roles', { slug: slug(), name: 'x', permissions: [], reason: 'why' });
    const roleIdCreated = (created.body as { id: string }).id;
    const other = await staffWith([]);
    const target = randomUUID();
    await writeEntries(other.id, [
      { action: 'driver.viewed', targetId: target, createdAt: '2030-01-01T00:00:00Z' },
      { action: 'driver.viewed', createdAt: '2030-01-02T00:00:00Z' },
      { action: 'driver.noted', createdAt: '2030-01-03T00:00:00Z' },
    ]);

    const bySa = (await search(auditor, { staffUserId: sa.id })).body as Page;
    expect(bySa).toEqual({
      items: [
        {
          id: expect.stringMatching(/^[1-9]\d*$/) as string,
          staffUserId: sa.id,
          staffEmail: expect.stringMatching(/^sa-/) as string,
          staffDisplayName: 'SA',
          action: 'role.create',
          permission: 'roles.manage',
          targetType: 'staff_role',
          targetId: roleIdCreated,
          reason: 'why',
          ip: expect.stringMatching(/127\.0\.0\.1/) as string,
          before: null,
          after: expect.objectContaining({ id: roleIdCreated }) as unknown,
          createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) as string,
        },
      ],
      nextCursor: null,
    });
    expect(((await search(auditor, { targetType: 'staff_role', targetId: roleIdCreated })).body as Page).items.map((i) => i.staffUserId)).toEqual([sa.id]);
    expect(((await search(auditor, { targetType: 'driver', targetId: target })).body as Page).items).toHaveLength(1);
    expect(((await search(auditor, { targetType: 'staff_role', targetId: target })).body as Page).items).toHaveLength(0);
    expect(((await search(auditor, { staffUserId: other.id, action: 'driver.noted' })).body as Page).items.map((i) => i.createdAt)).toEqual([
      '2030-01-03T00:00:00.000Z',
    ]);
    expect(((await search(auditor, { staffUserId: other.id, permission: 'drivers.view' })).body as Page).items).toHaveLength(3);
    expect(((await search(auditor, { staffUserId: other.id, permission: 'roles.manage' })).body as Page).items).toHaveLength(0);
    const range = async (from: string, to: string) =>
      ((await search(auditor, { staffUserId: other.id, from, to })).body as Page).items.map((i) => i.createdAt);
    expect(await range('2030-01-02T00:00:00Z', '2030-01-02T00:00:00Z')).toEqual(['2030-01-02T00:00:00.000Z']); // both ends inclusive
    expect(await range('2030-01-02T07:00:00+07:00', '2030-01-03T00:00:00Z')).toEqual(['2030-01-03T00:00:00.000Z', '2030-01-02T00:00:00.000Z']);
    // Later as text, earlier in time: compared as instants
    expect(await range('2030-01-02T06:00:00+07:00', '2030-01-01T23:30:00Z')).toEqual([]);
  });

  it('is 400 for a bad filter or cursor', async () => {
    const auditor = await staffWithPerms('audit.view');
    const at = '2030-01-01T00:00:00.000000Z';
    for (const query of [
      { from: '2030-01-02T00:00:00Z', to: '2030-01-01T00:00:00Z' },
      { from: '2030-01-01T23:30:00-01:00', to: '2030-01-02T00:00:00Z' }, // earlier as text, later in time
      { from: '0000-01-01T00:00:00Z' },
      { to: '2030-01-01T00:00:00+16:00' },
      { from: 'yesterday' },
      { limit: 0 },
      { limit: 101 },
      { staffUserId: 'nope' },
      { permission: 'drivers.fly' },
      { action: '   ' },
      { cursor: 'not-a-cursor' },
      { cursor: cursor({ at, id: '9223372036854775808' }) },
      { cursor: cursor({ at, id: '0' }) },
      { cursor: cursor({ at, id: '-1' }) },
      { cursor: cursor({ at: '0000-01-01T00:00:00.000000Z', id: '1' }) },
      { cursor: `${cursor({ at, id: '1' })}!` },
      { from: '2030-01-02T00:00:00.000002Z', to: '2030-01-02T00:00:00.000001Z' },
      { from: '2030-01-01T00:00:00-16:00' },
      { from: '2030-01-02T00:00:00.1234567Z' },
      { to: '2030-01-02T00:00:00.1234567Z' },
      { from: `2030-01-02T00:00:00.${'1'.repeat(300)}Z` },
      { to: `2030-01-02T00:00:00.${'1'.repeat(300)}Z` },
    ]) {
      expect([query, (await search(auditor, query)).status]).toEqual([query, HttpStatus.BAD_REQUEST]);
    }
    expect((await search(auditor, { cursor: cursor({ at, id: '9223372036854775807' }) })).status).toBe(HttpStatus.OK);
    // Anything Postgres stores is a fine bound
    for (const query of [
      { from: '1999-12-31T23:59:59Z' },
      { from: '2030-01-01T00:00:00+15:59', to: '2030-01-02T00:00:00-15:59' },
      { from: '2030-01-02T00:00:00.000001Z', to: '2030-01-02T00:00:00.000001Z' },
      { from: '2030-01-02T00:00:00.123456Z', to: '2030-01-02T00:00:00.123456Z' },
    ]) {
      expect([query, (await search(auditor, query)).status]).toEqual([query, HttpStatus.OK]);
    }
  });

  it('pages newest first through rows sharing one created_at, with no gaps or repeats', async () => {
    const auditor = await staffWithPerms('audit.view');
    const writer = await staffWith([]);
    // One transaction: every row gets the same now()
    await db().transaction(async (tx) => {
      for (let i = 0; i < 5; i++) {
        await app.get(AdminAuditRepository).append(tx, { staffUserId: writer.id, action: 'driver.viewed', permission: 'drivers.view', targetType: 'driver', targetId: `d${i}` });
      }
    });
    const seen: string[] = [];
    let next: string | null = null;
    let pages = 0;
    do {
      const res = await search(auditor, { staffUserId: writer.id, limit: 2, ...(next ? { cursor: next } : {}) });
      expect(res.status).toBe(HttpStatus.OK);
      const page = res.body as Page;
      seen.push(...page.items.map((i) => i.id));
      next = page.nextCursor;
      pages++;
    } while (next && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(seen).toEqual([...seen].sort((x, y) => Number(BigInt(y) - BigInt(x))));
    expect(new Set(seen).size).toBe(5);
  });
});
