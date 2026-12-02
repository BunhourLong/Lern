import { randomBytes, randomUUID } from 'node:crypto';
import { BadRequestException, Controller, Get, HttpStatus, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { type AdminAuditEntry, AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { AdminRoute, AdminRule, type AdminRuleFn, noSelfStaff, noSelfUser, RequirePermission } from '../src/admin/admin.decorators';
import { createSuperAdmin } from '../src/admin/create-super-admin';
import { canAssignRolesToStaff } from '../src/admin/domain/attribute-rules';
import { StaffAuthRepository } from '../src/admin/staff-auth.repository';
import { hashSessionToken, StaffAuthService } from '../src/admin/staff-auth.service';
import { bootApp, uniquePhone } from './support/actors';

const allow: AdminRuleFn = () => true;

@AdminRoute()
@Controller('admin/rbac-probe')
class RbacProbeController {
  @Get('open')
  open(): string {
    return 'ok';
  }

  @Get('rides')
  @RequirePermission('rides.view')
  rides(): string {
    return 'ok';
  }

  @Get('ban')
  @RequirePermission('drivers.ban')
  ban(): string {
    return 'ok';
  }

  @Get('both')
  @RequirePermission('rides.view', 'drivers.ban')
  both(): string {
    return 'ok';
  }

  @Get('staff/:id')
  @RequirePermission('staff.view')
  @AdminRule(noSelfStaff('id'))
  staff(): string {
    return 'ok';
  }

  @Get('drivers/:driverId')
  @RequirePermission('drivers.view')
  @AdminRule(noSelfUser('driverId'))
  driver(): string {
    return 'ok';
  }

  // The rule names a param the route doesn't have
  @Get('missing/:other')
  @RequirePermission('staff.view')
  @AdminRule(noSelfStaff('id'))
  missing(): string {
    return 'ok';
  }

  // Applied bottom-up: an overwriting decorator would keep only `allow`
  @Get('stacked/:id')
  @RequirePermission('staff.view')
  @AdminRule(allow)
  @AdminRule(noSelfStaff('id'))
  stacked(): string {
    return 'ok';
  }
}

// A handler rule must add to the class's rules, never replace them
@AdminRoute()
@AdminRule(noSelfStaff('id'))
@Controller('admin/rbac-class-probe')
class ClassRuleProbeController {
  @Get(':id')
  @RequirePermission('staff.view')
  @AdminRule(allow)
  get(): string {
    return 'ok';
  }
}

let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const get = (path: string, cookie: string) => http().get(path).set('cookie', cookie);

// A live session straight in the table: no login round trip, so this suite never touches the login rate limits
async function sessionFor(staffUserId: string) {
  const raw = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  await sql(`INSERT INTO staff_sessions (staff_user_id, token_hash, csrf_token, expires_at) VALUES ($1, $2, $3, now() + interval '8 hours')`, [
    staffUserId,
    hashSessionToken(raw),
    csrf,
  ]);
  return { cookie: `lern_staff=${raw}`, csrf };
}

const PASSWORD = 'correct horse battery';
async function superAdmin() {
  const { id } = await createSuperAdmin(db(), { email: `sa-${randomUUID()}@lern.example`, displayName: 'SA', password: PASSWORD });
  return { id, ...(await sessionFor(id)) };
}

// The flag and the super_admin role change together or not at all (checked at commit)
const demote = (staffUserId: string) =>
  db().transaction(async (tx) => {
    await tx.query('UPDATE staff_users SET is_super_admin = false WHERE id = $1', [staffUserId]);
    await tx.query(`DELETE FROM staff_role_assignments a USING staff_roles r WHERE a.role_id = r.id AND r.slug = 'super_admin' AND a.staff_user_id = $1`, [
      staffUserId,
    ]);
  });

async function staffWith(roleIds: string[]) {
  const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_users (email, display_name) VALUES ($1, 'Staff') RETURNING id`, [
    `staff-${randomUUID()}@lern.example`,
  ]);
  for (const roleId of roleIds) await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [id, roleId]);
  return { id, ...(await sessionFor(id)) };
}

const roleId = async (slug: string) => (await sql<{ id: string }[]>('SELECT id FROM staff_roles WHERE slug = $1', [slug]))[0].id;
// Own roles, so no test edits a starter role other suites may read
async function customRole(permissions: string[]): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_roles (slug, name) VALUES ($1, 'Probe') RETURNING id`, [
    `p_${randomUUID().replaceAll('-', '')}`,
  ]);
  await sql('INSERT INTO staff_role_permissions (role_id, permission) SELECT $1, unnest($2::text[])', [id, permissions]);
  return id;
}
const newUser = async () =>
  (await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [await uniquePhone(app)]))[0].id;

beforeAll(async () => {
  app = await (
    await bootApp({ controllers: [RbacProbeController, ClassRuleProbeController] }, { ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' })
  ).init();
});
afterAll(() => app.close());

describe('createSuperAdmin', () => {
  it('assigns the super_admin role in the same step, so the account passes permission checks', async () => {
    const sa = await superAdmin();
    expect(
      await sql('SELECT r.slug FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id WHERE a.staff_user_id = $1', [sa.id]),
    ).toEqual([{ slug: 'super_admin' }]);
    expect((await get('/admin/rbac-probe/both', sa.cookie)).status).toBe(HttpStatus.OK);
    expect((await get('/admin/auth/me', sa.cookie)).body).toMatchObject({ staff: { id: sa.id, isSuperAdmin: true } });
  });
});

describe('deny by default', () => {
  it('refuses an @AdminRoute() with no permission or self-route mark, even to a super admin', async () => {
    const sa = await superAdmin();
    expect((await get('/admin/rbac-probe/open', sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
  });

  it('keeps me, logout and logout-all open to signed-in staff with no role', async () => {
    const s = await staffWith([]);
    expect((await get('/admin/rbac-probe/rides', s.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    const me = await get('/admin/auth/me', s.cookie);
    expect(me.status).toBe(HttpStatus.OK);
    expect(me.body).toMatchObject({ staff: { id: s.id, isSuperAdmin: false } });
    expect((await http().post('/admin/auth/logout').set('cookie', s.cookie).set('x-csrf-token', s.csrf)).status).toBe(HttpStatus.NO_CONTENT);
    const again = await sessionFor(s.id);
    expect((await http().post('/admin/auth/logout-all').set('cookie', again.cookie).set('x-csrf-token', again.csrf)).status).toBe(
      HttpStatus.NO_CONTENT,
    );
    expect((await get('/admin/auth/me', again.cookie)).status).toBe(HttpStatus.UNAUTHORIZED);
  });
});

describe('permissions', () => {
  it('lets customer service view rides but not ban, and needs every listed permission', async () => {
    const cs = await staffWith([await roleId('customer_service')]);
    expect((await get('/admin/rbac-probe/rides', cs.cookie)).status).toBe(HttpStatus.OK);
    expect((await get('/admin/rbac-probe/ban', cs.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get('/admin/rbac-probe/both', cs.cookie)).status).toBe(HttpStatus.FORBIDDEN); // holds 1 of 2
  });

  it('unions the permissions of every role held', async () => {
    const s = await staffWith([await roleId('customer_service'), await customRole(['drivers.ban'])]);
    expect((await get('/admin/rbac-probe/both', s.cookie)).status).toBe(HttpStatus.OK);
  });

  it('applies a revoked permission or role from the very next request on the same cookie', async () => {
    const role = await customRole(['rides.view', 'drivers.ban']);
    const s = await staffWith([role]);
    expect((await get('/admin/rbac-probe/both', s.cookie)).status).toBe(HttpStatus.OK);
    await sql(`DELETE FROM staff_role_permissions WHERE role_id = $1 AND permission = 'drivers.ban'`, [role]);
    expect((await get('/admin/rbac-probe/both', s.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get('/admin/rbac-probe/rides', s.cookie)).status).toBe(HttpStatus.OK);
    await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [s.id]);
    expect((await get('/admin/rbac-probe/rides', s.cookie)).status).toBe(HttpStatus.FORBIDDEN);
  });

  it('demotes a super admin only atomically, and the demotion counts from the next request', async () => {
    const sa = await superAdmin();
    await expect(sql('UPDATE staff_users SET is_super_admin = false WHERE id = $1', [sa.id])).rejects.toThrow(/must match super_admin/);
    expect((await get('/admin/rbac-probe/rides', sa.cookie)).status).toBe(HttpStatus.OK);
    await demote(sa.id);
    expect((await get('/admin/rbac-probe/rides', sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get('/admin/auth/me', sa.cookie)).body).toMatchObject({ staff: { isSuperAdmin: false } });
  });

  // Each promotion's FK check key-share-locks the other account (assigned_by); the commit check must not wait on that
  it('commits two overlapping promotions that name each other as assigner, without a deadlock', async () => {
    const [a, b] = [await staffWith([]), await staffWith([])];
    const saRole = await roleId('super_admin');
    const [ra, rb] = [db().createQueryRunner(), db().createQueryRunner()];
    try {
      for (const [r, who, by] of [[ra, a.id, b.id], [rb, b.id, a.id]] as const) {
        await r.connect();
        await r.startTransaction();
        await r.query('INSERT INTO staff_role_assignments (staff_user_id, role_id, assigned_by) VALUES ($1, $2, $3)', [who, saRole, by]);
        await r.query('UPDATE staff_users SET is_super_admin = true WHERE id = $1', [who]);
      }
      const commits = await Promise.allSettled([ra.commitTransaction(), rb.commitTransaction()]);
      expect(commits.map((c) => (c.status === 'rejected' ? (c.reason as Error).message : c.status))).toEqual(['fulfilled', 'fulfilled']);
      expect(
        await sql(
          `SELECT u.is_super_admin, count(a.role_id)::int AS n FROM staff_users u
           LEFT JOIN staff_role_assignments a ON a.staff_user_id = u.id AND a.role_id = $2
           WHERE u.id = ANY($1::uuid[]) GROUP BY u.id`,
          [[a.id, b.id], saRole],
        ),
      ).toEqual([
        { is_super_admin: true, n: 1 },
        { is_super_admin: true, n: 1 },
      ]);
    } finally {
      for (const r of [ra, rb]) {
        if (r.isTransactionActive) await r.rollbackTransaction();
        await r.release();
      }
    }
  });

  // Gate: a promotion held open on its own connection. The session's staff row lock waits for it, and the summary
  // read after the lock must see the committed role.
  it('reports a promotion that commits while the session is being created', async () => {
    const repo = app.get(StaffAuthRepository);
    const address = `sa-${randomUUID()}@lern.example`;
    const { id } = await createSuperAdmin(db(), { email: address, displayName: 'SA', password: PASSWORD });
    await demote(id);
    const account = (await repo.findAccountByEmail(address))!;
    const promoter = db().createQueryRunner();
    await promoter.connect();
    try {
      await promoter.startTransaction();
      const [{ pid }] = (await promoter.query('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
      await promoter.query('UPDATE staff_users SET is_super_admin = true WHERE id = $1', [id]);
      await promoter.query('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [id, await roleId('super_admin')]);

      let settled = false;
      const creating = repo
        .createSessionIfEligible({
          staffUserId: id,
          expectedEmail: address,
          expectedPasswordUpdatedAt: account.passwordUpdatedAt,
          tokenHash: randomUUID(),
          csrfToken: 'c',
          ip: undefined,
          userAgent: undefined,
        })
        .finally(() => (settled = true));
      // Proof of overlap from the database's side: some backend is waiting on the promoter's lock
      let blocked = false;
      for (let waited = 0; waited < 2000 && !settled && !blocked; waited += 20) {
        const [{ n }] = await sql<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid]);
        blocked = n > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 20));
      }
      await promoter.commitTransaction();

      expect(await creating).toMatchObject({ staff: { id, isSuperAdmin: true } });
      expect(blocked).toBe(true);
    } finally {
      if (promoter.isTransactionActive) await promoter.rollbackTransaction();
      await promoter.release();
    }
  });

  it('reports the same isSuperAdmin at login as /admin/auth/me', async () => {
    // Real login, without counting against the shared loopback rate-limit window admin-auth.int-spec measures
    jest.spyOn(StaffAuthService.prototype as unknown as { limit: () => Promise<void> }, 'limit').mockResolvedValue();
    try {
      for (const demoted of [false, true]) {
        const address = `sa-${randomUUID()}@lern.example`;
        const { id } = await createSuperAdmin(db(), { email: address, displayName: 'SA', password: PASSWORD });
        if (demoted) await demote(id);
        const res = await http().post('/admin/auth/login').send({ email: address, password: PASSWORD });
        expect(res.status).toBe(HttpStatus.OK);
        expect(res.body).toMatchObject({ status: 'authenticated', staff: { id, isSuperAdmin: !demoted } });
        const cookie = (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
        expect((await get('/admin/auth/me', cookie)).body).toMatchObject({ staff: { id, isSuperAdmin: !demoted } });
      }
    } finally {
      jest.restoreAllMocks();
    }
  });
});

describe('invite delegations in the session', () => {
  it('loads each role’s outbound invite delegations live, and the assignment rule follows them', async () => {
    const [manager, target, delegate] = [
      await customRole(['staff.manage', 'staff.invite']),
      await customRole(['users.view']),
      await customRole(['staff.invite']),
    ];
    const delegateRole = { id: delegate, slug: 'delegate', isSystem: false, permissions: ['staff.invite'] as const, invitableRoleIds: [target] };
    await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2)', [target, manager]);
    const s = await staffWith([manager]);
    const live = async () => (await app.get(StaffAuthRepository).validateAndSlideSession(hashSessionToken(s.cookie.slice('lern_staff='.length))))!;
    const other = randomUUID();

    expect((await live()).roles).toMatchObject([{ id: manager, invitableRoleIds: [target] }]);
    expect(canAssignRolesToStaff(await live(), other, [], [delegateRole])).toBe(true);
    await sql('DELETE FROM staff_role_assignable_by WHERE role_id = $1 AND assigner_role_id = $2', [target, manager]);
    expect((await live()).roles).toMatchObject([{ id: manager, invitableRoleIds: [] }]);
    expect(canAssignRolesToStaff(await live(), other, [], [delegateRole])).toBe(false);
  });
});

describe('attribute rules in the guard', () => {
  it('blocks acting on your own staff account in any uuid spelling, even as super admin', async () => {
    const sa = await superAdmin();
    for (const id of [sa.id, sa.id.toUpperCase(), `{${sa.id}}`, sa.id.replaceAll('-', '')]) {
      expect((await get(`/admin/rbac-probe/staff/${encodeURIComponent(id)}`, sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    }
    const other = await staffWith([]);
    expect((await get(`/admin/rbac-probe/staff/${other.id}`, sa.cookie)).status).toBe(HttpStatus.OK);
  });

  it('blocks acting on your own rider/driver account, even as super admin', async () => {
    const sa = await superAdmin();
    const mine = await newUser();
    const someoneElse = await newUser();
    await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [sa.id, mine]);
    expect((await get(`/admin/rbac-probe/drivers/${mine}`, sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get(`/admin/rbac-probe/drivers/${mine.toUpperCase()}`, sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get(`/admin/rbac-probe/drivers/${someoneElse}`, sa.cookie)).status).toBe(HttpStatus.OK);
    const unlinked = await superAdmin();
    expect((await get(`/admin/rbac-probe/drivers/${mine}`, unlinked.cookie)).status).toBe(HttpStatus.OK);
  });

  it('runs class rules alongside handler rules, and stacked rules on one handler', async () => {
    const sa = await superAdmin();
    const other = await staffWith([]);
    expect((await get(`/admin/rbac-class-probe/${sa.id}`, sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get(`/admin/rbac-class-probe/${other.id}`, sa.cookie)).status).toBe(HttpStatus.OK);
    expect((await get(`/admin/rbac-probe/stacked/${sa.id}`, sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await get(`/admin/rbac-probe/stacked/${other.id}`, sa.cookie)).status).toBe(HttpStatus.OK);
  });

  it('fails closed when the rule’s param is missing', async () => {
    const sa = await superAdmin();
    expect((await get(`/admin/rbac-probe/missing/${randomUUID()}`, sa.cookie)).status).toBe(HttpStatus.FORBIDDEN);
  });
});

describe('AdminAuditRepository.append', () => {
  const audit = () => app.get(AdminAuditRepository);
  const rowsFor = (targetId: string) => sql('SELECT * FROM admin_audit_log WHERE target_id = $1', [targetId]);
  const nameOf = async (id: string) => (await sql<{ display_name: string }[]>('SELECT display_name FROM staff_users WHERE id = $1', [id]))[0].display_name;

  it('stores who, what, why, from where, before and after (arrays included), dated by the database', async () => {
    const { id: staffUserId } = await superAdmin();
    const targetId = randomUUID();
    const { id, now } = await db().transaction(async (tx) => {
      const [{ now }] = await tx.query<{ now: Date }[]>('SELECT now()');
      const written = await audit().append(tx, {
        staffUserId,
        action: 'driver.banned',
        permission: 'drivers.ban',
        targetType: 'driver',
        targetId,
        reason: '  fraud report #12 ',
        ip: '10.0.0.1',
        before: ['active', 1],
        after: { status: 'banned', tags: ['fraud'] },
      });
      return { ...written, now };
    });
    expect(await rowsFor(targetId)).toEqual([
      {
        id,
        staff_user_id: staffUserId,
        action: 'driver.banned',
        permission: 'drivers.ban',
        target_type: 'driver',
        target_id: targetId,
        reason: 'fraud report #12',
        ip: '10.0.0.1',
        before: ['active', 1],
        after: { status: 'banned', tags: ['fraud'] },
        created_at: now,
      },
    ]);

    const plain = randomUUID();
    await db().transaction((tx) => audit().append(tx, { staffUserId, action: 'driver.viewed', permission: 'drivers.view', targetType: 'driver', targetId: plain }));
    expect(await rowsFor(plain)).toMatchObject([{ reason: null, ip: null, before: null, after: null }]);
  });

  it('rolls back with the transaction it was written in', async () => {
    const { id: staffUserId } = await superAdmin();
    const targetId = randomUUID();
    await expect(
      db().transaction(async (tx) => {
        await tx.query(`UPDATE staff_users SET display_name = 'Changed' WHERE id = $1`, [staffUserId]);
        await audit().append(tx, { staffUserId, action: 'staff.renamed', permission: 'staff.manage', targetType: 'staff', targetId });
        throw new Error('sibling work failed');
      }),
    ).rejects.toThrow('sibling work failed');
    expect(await rowsFor(targetId)).toEqual([]);
    expect(await nameOf(staffUserId)).toBe('SA');
  });

  it('refuses a missing or blank reason on the four sensitive permissions, before SQL, and the change rolls back', async () => {
    const { id: staffUserId } = await superAdmin();
    for (const permission of ['drivers.ban', 'ledger.adjust', 'users.phone.reveal', 'roles.manage'] as const) {
      for (const reason of [undefined, null, '', '   ']) {
        const targetId = randomUUID();
        await expect(
          db().transaction(async (tx) => {
            await tx.query(`UPDATE staff_users SET display_name = 'Changed' WHERE id = $1`, [staffUserId]);
            await audit().append(tx, { staffUserId, action: 'x', permission, targetType: 'driver', targetId, reason });
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(await rowsFor(targetId)).toEqual([]);
      }
    }
    expect(await nameOf(staffUserId)).toBe('SA');
  });

  it('refuses malformed entries with a 400 before SQL', async () => {
    const { id: staffUserId } = await superAdmin();
    const ok: AdminAuditEntry = { staffUserId, action: 'x', permission: 'drivers.view', targetType: 'driver', targetId: 'd1' };
    for (const bad of [
      { ...ok, staffUserId: 'not-a-uuid' },
      { ...ok, permission: 'drivers.delete' as AdminAuditEntry['permission'] },
      { ...ok, action: '  ' },
      { ...ok, targetType: '' },
      { ...ok, targetId: 'd\u00001' },
      { ...ok, ip: ' ' },
      { ...ok, reason: 'x'.repeat(1001) },
    ]) {
      await expect(db().transaction((tx) => audit().append(tx, bad))).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('refuses to write outside a transaction', async () => {
    const { id: staffUserId } = await superAdmin();
    const targetId = randomUUID();
    await expect(
      audit().append(db().manager, { staffUserId, action: 'x', permission: 'drivers.view', targetType: 'driver', targetId }),
    ).rejects.toThrow(/active transaction/);
    expect(await rowsFor(targetId)).toEqual([]);
  });

  it('is append-only in Postgres', async () => {
    const { id: staffUserId } = await superAdmin();
    const targetId = randomUUID();
    await db().transaction((tx) => audit().append(tx, { staffUserId, action: 'x', permission: 'drivers.view', targetType: 'driver', targetId }));
    await expect(sql(`UPDATE admin_audit_log SET action = 'y' WHERE target_id = $1`, [targetId])).rejects.toThrow(/append-only/);
    await expect(sql('DELETE FROM admin_audit_log WHERE target_id = $1', [targetId])).rejects.toThrow(/append-only/);
    expect(await rowsFor(targetId)).toHaveLength(1);
  });
});
