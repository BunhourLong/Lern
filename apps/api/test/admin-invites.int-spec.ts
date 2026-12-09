import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { AdminInvitesRepository } from '../src/admin/admin-invites.repository';
import { AdminInvitesService } from '../src/admin/admin-invites.service';
import { createSuperAdmin } from '../src/admin/create-super-admin';
import { hashSessionToken, StaffAuthService } from '../src/admin/staff-auth.service';
import { bootApp } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';

type Staff = { id: string; cookie: string; csrf: string };

let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const send = (s: Staff, path: string, body?: object) => http().post(path).set('cookie', s.cookie).set('x-csrf-token', s.csrf).send(body);
const patch = (s: Staff, path: string, body: object) => http().patch(path).set('cookie', s.cookie).set('x-csrf-token', s.csrf).send(body);
const accept = (body: object) => http().post('/admin/invites/accept').send(body);
// What these tests read from an answer body (supertest types it any)
type Answer = { message?: string; status?: string; revokedAt?: string | null; retryAfter?: number; items?: Record<string, unknown>[]; nextCursor?: string | null };
const body = (res: { body: unknown }) => res.body as Answer;
const email = () => `invitee-${randomUUID()}@lern.example`;
const PASSWORD = 'a long enough secret';

// A live session straight in the table: no login round trip from loopback, whose per-IP window admin-auth counts
async function sessionFor(staffUserId: string): Promise<Staff> {
  const raw = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  await sql(
    `INSERT INTO staff_sessions (staff_user_id, token_hash, csrf_token, expires_at) VALUES ($1, $2, $3, now() + interval '8 hours')`,
    [staffUserId, hashSessionToken(raw), csrf],
  );
  return { id: staffUserId, cookie: `lern_staff=${raw}`, csrf };
}

async function superAdmin(): Promise<Staff> {
  const { id } = await createSuperAdmin(db(), { email: `sa-${randomUUID()}@lern.example`, displayName: 'SA', password: PASSWORD });
  return sessionFor(id);
}

async function staffWith(roleIds: string[], address = email()): Promise<Staff> {
  const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_users (email, display_name) VALUES ($1, 'Staff') RETURNING id`, [address]);
  for (const roleId of roleIds) await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [id, roleId]);
  return sessionFor(id);
}

async function customRole(permissions: string[], assignableBy: string[] = []): Promise<string> {
  const slug = `r_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_roles (slug, name) VALUES ($1, 'Probe') RETURNING id`, [slug]);
  await sql('INSERT INTO staff_role_permissions (role_id, permission) SELECT $1, unnest($2::text[])', [id, permissions]);
  await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) SELECT $1, unnest($2::uuid[])', [id, assignableBy]);
  return id;
}

// An inviter holding staff.invite, and a role only their role may invite into
async function delegation(): Promise<{ inviter: Staff; inviterRole: string; roleId: string }> {
  const inviterRole = await customRole(['staff.invite']);
  const roleId = await customRole(['rides.view'], [inviterRole]);
  return { inviter: await staffWith([inviterRole]), inviterRole, roleId };
}

const invite = async (s: Staff, roleId: string, address = email()) => {
  const res = await send(s, '/admin/invites', { email: address, displayName: 'Invitee', roleId });
  expect(res.status).toBe(HttpStatus.CREATED);
  return res.body as { id: string; token: string; email: string };
};
// Moves the invite past its expiry; created_at moves too, or CHECK (expires_at > created_at) refuses it
const expire = (id: string) =>
  sql(`UPDATE staff_invites SET created_at = created_at - interval '200 hours', expires_at = expires_at - interval '200 hours' WHERE id = $1`, [id]);
const inviteRow = async (id: string) =>
  (await sql<{ accepted: boolean; revoked: boolean }[]>(
    'SELECT accepted_at IS NOT NULL AS accepted, revoked_at IS NOT NULL AS revoked FROM staff_invites WHERE id = $1',
    [id],
  ))[0];
const staffCount = async (address: string) =>
  (await sql<{ n: number }[]>('SELECT count(*)::int AS n FROM staff_users WHERE lower(email) = $1', [address]))[0].n;
const audit = (targetId: string) =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id AS "staffUserId", action, permission, target_type AS "targetType", reason, ip, before, after
     FROM admin_audit_log WHERE target_id = $1 ORDER BY id`,
    [targetId],
  );
const gone = { statusCode: HttpStatus.GONE, message: 'Invite is invalid or expired' };
const garbageToken = () => randomBytes(32).toString('base64url');

// Waits until `n` statements wait on a lock; fails if a racer answers first, which means it never waited for a lock it
// should have queued behind
async function blocked(pending: Promise<unknown>[], n: number): Promise<void> {
  let done = false;
  for (const p of pending) void p.then(() => (done = true), () => (done = true));
  for (const end = Date.now() + 4_000; ; ) {
    if (done) throw new Error('answered without waiting for the lock');
    const [{ waiting }] = await sql<{ waiting: number }[]>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (waiting === n) return;
    if (Date.now() > end) throw new Error(`not all ${n} racers blocked (${waiting})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  // Own database: the race gates count lock waiters database-wide
  app = await (await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' })).init();
});
afterAll(() => app.close());
// Every accept here comes from loopback: each test (and race round) starts with a clean accept window. Only this suite
// uses these keys.
async function clearAcceptWindow(): Promise<void> {
  const redis = app.get(Redis);
  const keys = await redis.keys('rl:admin:invite-accept:*');
  if (keys.length) await redis.del(...keys);
}
beforeEach(clearAcceptWindow);

describe('invite flow', () => {
  it('super admin invites, invitee accepts, then signs in', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    const address = email();

    const created = await send(sa, '/admin/invites', { email: address.toUpperCase(), displayName: 'New Ops', roleId });
    expect(created.status).toBe(HttpStatus.CREATED);
    const { token } = created.body as { token: string };
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await sql<{ tokenHash: string; email: string; hours: number }[]>(
      `SELECT token_hash AS "tokenHash", email, round(extract(epoch FROM expires_at - created_at) / 3600)::int AS hours
       FROM staff_invites WHERE email = $1`,
      [address],
    );
    expect(row).toEqual({ tokenHash: createHash('sha256').update(token).digest('hex'), email: address, hours: 72 });

    const accepted = await accept({ token, password: PASSWORD });
    expect([accepted.status, accepted.headers['set-cookie'], accepted.headers['cache-control']]).toEqual([HttpStatus.NO_CONTENT, undefined, 'no-store']);
    const [staff] = await sql<{ id: string; displayName: string; status: string; roleIds: string[]; assignedBy: string; sessions: number }[]>(
      `SELECT u.id, u.display_name AS "displayName", u.status, array_agg(a.role_id) AS "roleIds", min(a.assigned_by::text) AS "assignedBy",
              (SELECT count(*)::int FROM staff_sessions s WHERE s.staff_user_id = u.id) AS sessions
       FROM staff_users u JOIN staff_role_assignments a ON a.staff_user_id = u.id WHERE u.email = $1 GROUP BY u.id`,
      [address],
    );
    expect(staff).toMatchObject({ displayName: 'New Ops', status: 'active', roleIds: [roleId], assignedBy: sa.id, sessions: 0 });

    // A TEST-NET address: the per-IP login window on loopback belongs to admin-auth.int-spec
    const login = await app.get(StaffAuthService).login({ email: address, password: PASSWORD }, '192.0.2.10', 'probe');
    expect(login).toMatchObject({ status: 'authenticated', staff: { id: staff.id, email: address, displayName: 'New Ops', isSuperAdmin: false } });
  });
});

describe('POST /admin/invites', () => {
  it('lets a delegated inviter invite for 1–168 hours, audits it without the token, and never stores an idempotent replay', async () => {
    const { inviter, roleId } = await delegation();
    const key = randomUUID();
    const res = await send(inviter, '/admin/invites', { email: email(), displayName: 'Short', roleId, ttlHours: 1 }).set('idempotency-key', key);
    expect(res.status).toBe(HttpStatus.CREATED);
    const body = res.body as Record<string, unknown>;
    expect(body).toMatchObject({ roleId, invitedBy: inviter.id, status: 'open', acceptedAt: null, revokedAt: null });
    expect(body).not.toHaveProperty('tokenHash');
    expect(Date.parse(body.expiresAt as string) - Date.parse(body.createdAt as string)).toBe(3_600_000);
    expect(await sql('SELECT 1 FROM idempotency_keys WHERE key = $1', [key])).toEqual([]);
    const { token, ...item } = body;
    expect(await audit(body.id as string)).toEqual([
      { staffUserId: inviter.id, action: 'staff.invite.create', permission: 'staff.invite', targetType: 'staff_invite', reason: null, ip: expect.any(String) as string, before: null, after: item },
    ]);
    expect(JSON.stringify(await audit(body.id as string))).not.toContain(token as string);
    for (const ttlHours of [0, 169]) {
      expect((await send(inviter, '/admin/invites', { email: email(), displayName: 'X', roleId, ttlHours })).status).toBe(HttpStatus.BAD_REQUEST);
    }
  });

  it('needs staff.invite and a delegation into that role; super_admin is never invitable; an unknown role is 400', async () => {
    const sa = await superAdmin();
    const { inviter, roleId } = await delegation();
    const other = await customRole(['rides.view']);
    const viewer = await staffWith([await customRole(['staff.view', 'staff.manage'], [])]);
    const superAdminRole = (await sql<{ id: string }[]>(`SELECT id FROM staff_roles WHERE slug = 'super_admin'`))[0].id;
    const create = (s: Staff, r: string) => send(s, '/admin/invites', { email: email(), displayName: 'X', roleId: r });

    expect((await http().post('/admin/invites').send({ email: email(), displayName: 'X', roleId })).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await create(viewer, roleId)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await create(inviter, other)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await create(sa, superAdminRole)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await create(inviter, superAdminRole)).status).toBe(HttpStatus.FORBIDDEN);
    expect((await create(sa, randomUUID())).status).toBe(HttpStatus.BAD_REQUEST);
    expect((await create(sa, other)).status).toBe(HttpStatus.CREATED);
  });

  it('refuses an email a staff member holds, disabled or in another case, and one with an open invite', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    const [taken, disabled] = [email(), email()];
    await staffWith([], taken);
    const { id } = await staffWith([], disabled);
    await sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [id]);
    for (const address of [taken.toUpperCase(), disabled]) {
      const res = await send(sa, '/admin/invites', { email: address, displayName: 'X', roleId });
      expect([res.status, body(res).message]).toEqual([HttpStatus.CONFLICT, 'A staff member with this email already exists']);
    }
    const first = await invite(sa, roleId);
    const again = await send(sa, '/admin/invites', { email: first.email, displayName: 'X', roleId });
    expect([again.status, body(again).message]).toEqual([HttpStatus.CONFLICT, 'An open invite for this email already exists']);
  });

  it('replaces an expired open invite, revoking it and naming it in the audit line', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    const old = await invite(sa, roleId);
    await expire(old.id);
    const fresh = await invite(sa, roleId, old.email);
    expect(await inviteRow(old.id)).toEqual({ accepted: false, revoked: true });
    expect((await audit(fresh.id))[0].after).toMatchObject({ id: fresh.id, replacedInviteId: old.id });
    expect((await accept({ token: old.token, password: PASSWORD })).body).toMatchObject(gone);
    expect((await accept({ token: fresh.token, password: PASSWORD })).status).toBe(HttpStatus.NO_CONTENT);
  });
});

describe('GET /admin/invites', () => {
  it('lists with staff.invite or staff.view, filters by status, pages by keyset, and never reads a token hash', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    const [open, accepted, revoked, expired] = [await invite(sa, roleId), await invite(sa, roleId), await invite(sa, roleId), await invite(sa, roleId)];
    expect((await accept({ token: accepted.token, password: PASSWORD })).status).toBe(HttpStatus.NO_CONTENT);
    expect((await send(sa, `/admin/invites/${revoked.id}/revoke`, {})).status).toBe(HttpStatus.OK);
    await expire(expired.id);

    for (const s of [await staffWith([await customRole(['staff.view'])]), await staffWith([await customRole(['staff.invite'])])]) {
      expect((await http().get('/admin/invites').set('cookie', s.cookie)).status).toBe(HttpStatus.OK);
    }
    const none = await staffWith([await customRole(['staff.manage'])]);
    expect((await http().get('/admin/invites').set('cookie', none.cookie)).status).toBe(HttpStatus.FORBIDDEN);

    for (const [status, inv] of [['open', open], ['accepted', accepted], ['revoked', revoked], ['expired', expired]] as const) {
      const items = body(await http().get(`/admin/invites?status=${status}&limit=100`).set('cookie', sa.cookie)).items as { id: string; status: string }[];
      expect(items.map((i) => i.id)).toContain(inv.id);
      expect(items.every((i) => i.status === status)).toBe(true);
    }

    const spy = jest.spyOn(AdminInvitesRepository.prototype, 'list');
    const seen: Record<string, unknown>[] = [];
    try {
      for (let cursor: string | null = null, pages = 0; pages === 0 || cursor; pages++) {
        const res: request.Response = await http().get(`/admin/invites?limit=2${cursor ? `&cursor=${cursor}` : ''}`).set('cookie', sa.cookie);
        expect(res.status).toBe(HttpStatus.OK);
        seen.push(...body(res).items!);
        cursor = body(res).nextCursor!;
      }
      // What the database handed back, before the serializer strips extras
      const raw = (await Promise.all(spy.mock.results.map((r) => r.value as Promise<Record<string, unknown>[]>))).flat();
      expect(raw.length).toBeGreaterThan(0);
      for (const row of raw) expect(Object.keys(row).filter((k) => /token|hash/i.test(k))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    const [{ n }] = await sql<{ n: number }[]>('SELECT count(*)::int AS n FROM staff_invites');
    expect(new Set(seen.map((i) => i.id)).size).toBe(n);
    expect(seen.map((i) => i.createdAt)).toEqual(seen.map((i) => i.createdAt).sort().reverse());
    for (const item of seen) expect(Object.keys(item).filter((k) => /token/i.test(k))).toEqual([]);
  });
});

describe('POST /admin/invites/:id/revoke', () => {
  it('lets anyone delegated into the role revoke, once; the token then stops working', async () => {
    const { inviter, inviterRole, roleId } = await delegation();
    const peer = await staffWith([inviterRole]);
    const outsider = await staffWith([await customRole(['staff.invite'])]);
    const inv = await invite(inviter, roleId);

    expect((await send(outsider, `/admin/invites/${inv.id}/revoke`, {})).status).toBe(HttpStatus.FORBIDDEN);
    const res = await send(peer, `/admin/invites/${inv.id}/revoke`, { reason: 'wrong person' });
    expect([res.status, body(res).status, typeof body(res).revokedAt]).toEqual([HttpStatus.OK, 'revoked', 'string']);
    expect(res.body).not.toHaveProperty('token');
    const again = await send(peer, `/admin/invites/${inv.id}/revoke`, {});
    expect([again.status, body(again).message]).toEqual([HttpStatus.CONFLICT, 'Invite is already revoked']);
    expect((await accept({ token: inv.token, password: PASSWORD })).body).toMatchObject(gone);
    expect((await audit(inv.id)).map((a) => [a.staffUserId, a.action, a.reason, (a.after as { status: string } | null)?.status])).toEqual([
      [inviter.id, 'staff.invite.create', null, 'open'],
      [peer.id, 'staff.invite.revoke', 'wrong person', 'revoked'],
    ]);
    expect((await send(peer, `/admin/invites/${randomUUID()}/revoke`, {})).status).toBe(HttpStatus.NOT_FOUND);
  });

  it('replays a revoke sent again with the same Idempotency-Key', async () => {
    const sa = await superAdmin();
    const inv = await invite(sa, await customRole(['rides.view']));
    const key = randomUUID();
    const first = await send(sa, `/admin/invites/${inv.id}/revoke`, {}).set('idempotency-key', key);
    const replay = await send(sa, `/admin/invites/${inv.id}/revoke`, {}).set('idempotency-key', key);
    expect([first.status, replay.status, replay.body]).toEqual([HttpStatus.OK, HttpStatus.OK, first.body]);
    expect((await audit(inv.id)).map((a) => a.action)).toEqual(['staff.invite.create', 'staff.invite.revoke']);
  });

  it('revokes an expired invite, and refuses an accepted one with 409', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    const [expired, accepted] = [await invite(sa, roleId), await invite(sa, roleId)];
    await expire(expired.id);
    expect(body(await send(sa, `/admin/invites/${expired.id}/revoke`, {})).status).toBe('revoked');
    expect((await accept({ token: accepted.token, password: PASSWORD })).status).toBe(HttpStatus.NO_CONTENT);
    const res = await send(sa, `/admin/invites/${accepted.id}/revoke`, {});
    expect([res.status, body(res).message]).toEqual([HttpStatus.CONFLICT, 'Invite is already accepted']);
  });
});

describe('POST /admin/invites/accept', () => {
  it('takes JSON only, never cached, and a 12–128 character password', async () => {
    const sa = await superAdmin();
    const inv = await invite(sa, await customRole(['rides.view']));
    const form = await http().post('/admin/invites/accept').type('form').send({ token: inv.token, password: PASSWORD });
    expect([form.status, form.headers['cache-control']]).toEqual([HttpStatus.UNSUPPORTED_MEDIA_TYPE, 'no-store']);
    for (const password of ['x'.repeat(11), 'x'.repeat(129)]) expect((await accept({ token: inv.token, password })).status).toBe(HttpStatus.BAD_REQUEST);
    expect(await inviteRow(inv.id)).toEqual({ accepted: false, revoked: false });
  });

  it('never replays an accept: the same Idempotency-Key twice is 204, then 410', async () => {
    const sa = await superAdmin();
    const inv = await invite(sa, await customRole(['rides.view']));
    const key = randomUUID();
    expect((await accept({ token: inv.token, password: PASSWORD }).set('idempotency-key', key)).status).toBe(HttpStatus.NO_CONTENT);
    expect((await accept({ token: inv.token, password: PASSWORD }).set('idempotency-key', key)).body).toMatchObject(gone);
  });

  it('answers one 410 for an unknown, expired, accepted or revoked token', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    const [expired, accepted, revoked] = [await invite(sa, roleId), await invite(sa, roleId), await invite(sa, roleId)];
    await expire(expired.id);
    expect((await accept({ token: accepted.token, password: PASSWORD })).status).toBe(HttpStatus.NO_CONTENT);
    await send(sa, `/admin/invites/${revoked.id}/revoke`, {});
    for (const token of [garbageToken(), expired.token, accepted.token, revoked.token]) {
      const res = await accept({ token, password: PASSWORD });
      expect([res.status, res.body, res.headers['cache-control']]).toEqual([HttpStatus.GONE, expect.objectContaining(gone), 'no-store']);
    }
    expect(await staffCount(expired.email)).toBe(0);
  });

  it('voids the invite once the inviter is disabled or loses the delegation', async () => {
    const a = await delegation();
    const disabledInvite = await invite(a.inviter, a.roleId);
    await sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [a.inviter.id]);
    const b = await delegation();
    const undelegated = await invite(b.inviter, b.roleId);
    await sql('DELETE FROM staff_role_assignable_by WHERE role_id = $1', [b.roleId]);
    for (const inv of [disabledInvite, undelegated]) {
      expect((await accept({ token: inv.token, password: PASSWORD })).body).toMatchObject(gone);
      expect([await inviteRow(inv.id), await staffCount(inv.email)]).toEqual([{ accepted: false, revoked: false }, 0]);
    }
  });

  it('creates the account with the invite’s role and audits it as the new staff member', async () => {
    const { inviter, roleId } = await delegation();
    const inv = await invite(inviter, roleId);
    expect((await accept({ token: inv.token, password: PASSWORD })).status).toBe(HttpStatus.NO_CONTENT);
    const [staff] = await sql<{ id: string; isSuperAdmin: boolean; hash: string }[]>(
      `SELECT u.id, u.is_super_admin AS "isSuperAdmin", c.password_hash AS hash FROM staff_users u JOIN staff_credentials c ON c.staff_user_id = u.id WHERE u.email = $1`,
      [inv.email],
    );
    expect(staff).toMatchObject({ isSuperAdmin: false, hash: expect.stringMatching(/^scrypt\$32768\$8\$1\$/) as string });
    expect((await audit(inv.id)).at(-1)).toEqual({
      staffUserId: staff.id,
      action: 'staff.invite.accept',
      permission: 'staff.invite',
      targetType: 'staff_invite',
      reason: null,
      ip: expect.any(String) as string,
      before: null,
      after: { staffUserId: staff.id, roleId, invitedBy: inviter.id },
    });
  });

  it('answers 409 when the email got a staff account since the invite went out', async () => {
    const sa = await superAdmin();
    const inv = await invite(sa, await customRole(['rides.view']));
    await createSuperAdmin(db(), { email: inv.email, displayName: 'Other', password: PASSWORD });
    expect((await accept({ token: inv.token, password: PASSWORD })).status).toBe(HttpStatus.CONFLICT);
    expect(await inviteRow(inv.id)).toEqual({ accepted: false, revoked: false });
  });

  it('allows 20 attempts per IP per 15 minutes, then 429 with retryAfter; another IP keeps its own window', async () => {
    for (let i = 0; i < 20; i++) expect((await accept({ token: garbageToken(), password: PASSWORD })).status).toBe(HttpStatus.GONE);
    const res = await accept({ token: garbageToken(), password: PASSWORD });
    expect([res.status, body(res).message, body(res).retryAfter! > 0]).toEqual([HttpStatus.TOO_MANY_REQUESTS, 'Too many attempts', true]);
    const [key] = await app.get(Redis).keys('rl:admin:invite-accept:ip:*');
    const ttl = await app.get(Redis).ttl(key);
    expect(ttl > 890 && ttl <= 900).toBe(true);
    // A TEST-NET address: the service sees the ip the controller passes
    await expect(app.get(AdminInvitesService).accept({ token: garbageToken(), password: PASSWORD }, '192.0.2.31')).rejects.toMatchObject({ status: HttpStatus.GONE });
  });

  it('never lets the password hash out in an unexpected database error, and writes nothing', async () => {
    const sa = await superAdmin();
    const inv = await invite(sa, await customRole(['rides.view']));
    await sql(`CREATE FUNCTION fail_credentials() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
    await sql('CREATE TRIGGER fail_credentials BEFORE INSERT ON staff_credentials FOR EACH ROW EXECUTE FUNCTION fail_credentials()');
    try {
      const err = await app.get(AdminInvitesService).accept({ token: inv.token, password: PASSWORD }, '192.0.2.30').then(() => null, (e: unknown) => e as Error);
      // What a logger serializing the error and its cause would print
      const dump = JSON.stringify([err, err?.cause ?? null], (_k, v: unknown) => (v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v));
      expect([err instanceof Error, /scrypt\$/.test(dump), dump.includes('P0001')]).toEqual([true, false, true]);
    } finally {
      await sql('DROP TRIGGER fail_credentials ON staff_credentials');
      await sql('DROP FUNCTION fail_credentials()');
    }
    expect([await inviteRow(inv.id), await staffCount(inv.email)]).toEqual([{ accepted: false, revoked: false }, 0]);
  });
});

describe('races', () => {
  const ROUNDS = 5;
  const N = 5;
  // Warm pool: N racers, the gate and its waiter count
  beforeAll(() => Promise.all(Array.from({ length: N + 2 }, () => sql('SELECT 1'))));

  it(`lets exactly one of ${N} parallel accepts of one token win`, async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    for (let round = 0; round < ROUNDS; round++) {
      const inv = await invite(sa, roleId);
      await clearAcceptWindow(); // N accepts a round: 20 per window would end the race at round 5
      // EXCLUSIVE lets the token lookups through and holds every racer at its row lock
      await using gate = await lockTable(db(), 'staff_invites', 'EXCLUSIVE');
      const racing = Array.from({ length: N }, () => accept({ token: inv.token, password: PASSWORD }).then((r) => r));
      await gate.arrived(N);
      await gate.release();
      const res = await Promise.all(racing);
      expect(res.map((r) => r.status).sort()).toEqual([HttpStatus.NO_CONTENT, ...Array<number>(N - 1).fill(HttpStatus.GONE)]);
      expect([await staffCount(inv.email), await inviteRow(inv.id)]).toEqual([1, { accepted: true, revoked: false }]);
    }
  });

  it('decides an accept racing a revoke one way, leaving matching state', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    for (let round = 0; round < ROUNDS; round++) {
      const inv = await invite(sa, roleId);
      await using gate = await lockTable(db(), 'staff_invites', 'EXCLUSIVE');
      const racing = [accept({ token: inv.token, password: PASSWORD }).then((r) => r), send(sa, `/admin/invites/${inv.id}/revoke`, {}).then((r) => r)];
      await gate.arrived(2);
      await gate.release();
      const [accepted, revoked] = (await Promise.all(racing)).map((r) => r.status);
      const row = await inviteRow(inv.id);
      if (row.accepted) {
        expect(accepted).toBe(HttpStatus.NO_CONTENT);
        expect([revoked, row, await staffCount(inv.email)]).toEqual([HttpStatus.CONFLICT, { accepted: true, revoked: false }, 1]);
      } else {
        expect([accepted, revoked, row, await staffCount(inv.email)]).toEqual([HttpStatus.GONE, HttpStatus.OK, { accepted: false, revoked: true }, 0]);
      }
    }
  });

  // The create waits on the accept's invite lock, then finds the email taken; without that lock it would read the
  // invite as still open
  it('never opens an invite for an email an accept racing it just took', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    for (let round = 0; round < ROUNDS; round++) {
      const inv = await invite(sa, roleId);
      // Holds the accept after its invite lock and its staff_users insert
      await using gate = await lockTable(db(), 'staff_credentials');
      const accepting = accept({ token: inv.token, password: PASSWORD }).then((r) => r);
      await gate.arrived(1);
      const creating = send(sa, '/admin/invites', { email: inv.email, displayName: 'Again', roleId }).then((r) => r);
      await gate.arrived(2);
      await gate.release();
      const [a, c] = await Promise.all([accepting, creating]);
      expect([a.status, c.status, body(c).message]).toEqual([HttpStatus.NO_CONTENT, HttpStatus.CONFLICT, 'A staff member with this email already exists']);
      const [{ n }] = await sql<{ n: number }[]>(
        'SELECT count(*)::int AS n FROM staff_invites WHERE email = $1 AND accepted_at IS NULL AND revoked_at IS NULL',
        [inv.email],
      );
      expect([n, await staffCount(inv.email)]).toEqual([0, 1]);
    }
  });

  // Another invite to the email was created and accepted while this create sat between its checks and its insert
  it('refuses a create whose email got a staff account before its insert landed', async () => {
    const sa = await superAdmin();
    const roleId = await customRole(['rides.view']);
    for (let round = 0; round < ROUNDS; round++) {
      const address = email();
      // SHARE lets the create's FOR UPDATE lookup and staff check through and holds its INSERT
      await using gate = await lockTable(db(), 'staff_invites', 'SHARE');
      const creating = send(sa, '/admin/invites', { email: address, displayName: 'Late', roleId }).then((r) => r);
      await gate.arrived(1);
      await gate.manager.query(`INSERT INTO staff_users (email, display_name) VALUES ($1, 'Fast')`, [address]);
      await gate.manager.query(
        `INSERT INTO staff_invites (email, display_name, role_id, invited_by, token_hash, expires_at, accepted_at)
         VALUES ($1, 'Fast', $2, $3, $4, now() + interval '1 hour', now())`,
        [address, roleId, sa.id, randomUUID()],
      );
      await gate.release();
      const res = await creating;
      expect([res.status, body(res).message]).toEqual([HttpStatus.CONFLICT, 'A staff member with this email already exists']);
      const [{ n }] = await sql<{ n: number }[]>('SELECT count(*)::int AS n FROM staff_invites WHERE email = $1 AND accepted_at IS NULL', [address]);
      expect(n).toBe(0);
    }
  });

  // The accept holds the inviter's account and the invite's role shared until it commits: a disable or a delegation
  // edit can't land between its authority check and its commit. One at a time: a disable locks every active super
  // admin, so next to a super admin's role edit it would queue behind that edit instead of behind the accept.
  it('holds a staff disable, then a delegation edit, until a racing accept commits', async () => {
    const sa = await superAdmin();
    const { inviter, roleId } = await delegation();
    const writes = [
      () => send(sa, `/admin/staff/${inviter.id}/disable`, { reason: 'left' }),
      () => patch(sa, `/admin/roles/${roleId}`, { assignableByRoleIds: [], reason: 'tighten' }),
    ];
    // Both up front: the disable also ends the inviter's sessions
    const invites = [await invite(inviter, roleId), await invite(inviter, roleId)];
    for (const [i, write] of writes.entries()) {
      if (i === 1) await sql(`UPDATE staff_users SET status = 'active', disabled_at = NULL WHERE id = $1`, [inviter.id]);
      const inv = invites[i];
      await using gate = await lockTable(db(), 'staff_credentials');
      const accepting = accept({ token: inv.token, password: PASSWORD }).then((r) => r);
      await gate.arrived(1);
      const other = write().then((r) => r);
      await blocked([other], 2);
      await gate.release();
      expect([(await accepting).status, (await other).status, await staffCount(inv.email)]).toEqual([HttpStatus.NO_CONTENT, HttpStatus.OK, 1]);
    }
  });
});
