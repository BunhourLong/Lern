import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { TokenPair } from '@lern/contracts';
import { randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { OutboxService } from '../src/outbox/outbox.service';
import { RealtimeGateway } from '../src/realtime/realtime.gateway';
import { bootApp, signIn } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

let app: INestApplication<App>;
let db: DataSource;
let database: string;
const { send, staffWithPerms, staffWith, customRole, superAdmin } = staffHelpers(() => app);
const permission = 'users.force_logout';
const staff = () => staffWithPerms(permission);
const http = () => request(app.getHttpServer());
const path = (id: string) => `/admin/users/${id}/force-logout`;
const force = (s: Staff, id: string, key: string = randomUUID(), body?: object) => send(s, 'post', path(id), body, key);
const refresh = ({ refreshToken }: TokenPair) => http().post('/auth/refresh').send({ refreshToken });
const audit = (id: string) => db.query<unknown[]>(
  'SELECT staff_user_id, action, permission, reason, before, after FROM admin_audit_log WHERE target_type = $1 AND target_id = $2',
  ['user', id],
);
const pending = (id: string) => db.query<unknown[]>('SELECT topic FROM outbox_events WHERE $1 = ANY(recipients)', [id]);
const sockets: Socket[] = [];

async function connect(token: string, server = app) {
  const socket = io(await server.getUrl(), { transports: ['websocket'], auth: { token }, reconnection: false });
  sockets.push(socket);
  const ended = new Promise<string>((resolve) => {
    socket.once('disconnect', resolve);
    socket.once('logout-probe', () => resolve('still connected'));
  });
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('connect_error', reject));
  return { ended, who: () => socket.timeout(1000).emitWithAck('whoami') as Promise<unknown> };
}

beforeAll(async () => {
  database = await isolatedDatabase();
  app = await bootApp({}, { DATABASE_URL: database, ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  db = app.get(DataSource);
  await Promise.all(Array.from({ length: 6 }, () => db.query('SELECT 1')));
});
afterEach(() => {
  jest.restoreAllMocks();
  sockets.splice(0).forEach((s) => s.disconnect());
});
afterAll(() => app.close());

it('ends both phones, leaves a bystander online and replays without ending a later login', async () => {
  const a = await signIn(app);
  const b = await signIn(app, a.phone);
  const other = await signIn(app);
  const first = await connect(a.tokens.accessToken);
  const second = await connect(b.tokens.accessToken);
  const bystander = await connect(other.tokens.accessToken);
  const s = await staff();
  const key = randomUUID();
  const act = () => force(s, a.id.toUpperCase(), key, { reason: '  lost phone  ' });
  await act().expect(204);
  expect(await Promise.all([first.ended, second.ended])).toEqual(['io server disconnect', 'io server disconnect']);
  await refresh(a.tokens).expect(401);
  await refresh(b.tokens).expect(401);
  await refresh(other.tokens).expect(200);
  expect(await bystander.who()).toEqual({ id: other.id, roles: ['rider'] });
  await http().get('/me').set(a.auth).expect(200);
  const { exp, iat } = app.get(JwtService).verify<{ exp: number; iat: number }>(a.tokens.accessToken);
  expect(exp - iat).toBe(900);
  const later = await signIn(app, a.phone);
  await force(s, a.id, key.toUpperCase(), { reason: 'lost phone' }).expect(204);
  await force(s, a.id, key, { reason: 'different' }).expect(422);
  await force(s, other.id, key, { reason: 'lost phone' }).expect(422);
  await refresh(later.tokens).expect(200);
  expect(await audit(a.id)).toEqual([{
    staff_user_id: s.id, action: 'user.force_logout', permission, reason: 'lost phone',
    before: { sessions: 2 }, after: { sessions: 0 },
  }]);
});

it('denies bearer, missing CSRF, wrong grant, self, unknown target and malformed action without effects', async () => {
  const a = await signIn(app);
  const s = await staff();
  await http().post(path(a.id)).set(a.auth).expect(401);
  await http().post(path(a.id)).set('cookie', s.cookie).expect(403);
  await force(await staffWithPerms('users.view'), a.id).expect(403);
  const linked = await superAdmin();
  await db.query('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [linked.id, a.id]);
  await force(linked, a.id.toUpperCase()).expect(403);
  await force(s, randomUUID()).expect(404);
  await force(s, 'bad').expect(400);
  await force(s, a.id, 'bad').expect(400);
  await send(s, 'post', path(a.id)).expect(400);
  for (const reason of ['', ' ', 'x'.repeat(1001), 'a\0b']) await force(s, a.id, randomUUID(), { reason }).expect(400);
  expect(await audit(a.id)).toEqual([]);
  expect(await pending(a.id)).toEqual([]);
  await refresh(a.tokens).expect(200);
});

it.each(['permission', 'link', 'disabled'])('rechecks %s after the staff guard', async (change) => {
  const a = await signIn(app);
  const role = await customRole([permission]);
  const s = await staffWith([role]);
  await using gate = await lockTable(db, change === 'permission' ? 'staff_roles' : 'staff_users', 'EXCLUSIVE');
  const acting = force(s, a.id).then((r) => r.status);
  await gate.arrived(1);
  if (change === 'permission') await gate.manager.query('DELETE FROM staff_role_permissions WHERE role_id = $1', [role]);
  if (change === 'link') await gate.manager.query('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, a.id]);
  if (change === 'disabled') await gate.manager.query("UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1", [s.id]);
  await gate.release();
  expect(await acting).toBe(change === 'disabled' ? 401 : 403);
  expect(await audit(a.id)).toEqual([]);
  await refresh(a.tokens).expect(200);
});

it('rolls back both devices, outbox and key on audit failure, then accepts the same key', async () => {
  const a = await signIn(app);
  const b = await signIn(app, a.phone);
  const s = await staff();
  const key = randomUUID();
  const socket = await connect(a.tokens.accessToken);
  jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('unavailable'));
  const outbox = app.get(OutboxService);
  const kick = jest.spyOn(outbox, 'kick');
  await force(s, a.id, key).expect(500);
  expect(await pending(a.id)).toEqual([]);
  expect(await audit(a.id)).toEqual([]);
  expect(await socket.who()).toMatchObject({ id: a.id });
  await refresh(a.tokens).expect(200);
  await refresh(b.tokens).expect(200);
  await outbox.onModuleDestroy();
  try {
    kick.mockClear();
    await force(s, a.id, key).expect(204);
    expect(kick).toHaveBeenCalledTimes(1);
    expect(await pending(a.id)).toHaveLength(1);
  } finally {
    outbox.onModuleInit();
    outbox.kick();
  }
  expect(await socket.ended).toBe('io server disconnect');
  expect(await audit(a.id)).toHaveLength(1);
});

it('commits once even if the reply fails after commit and another staff member uses the same key', async () => {
  const a = await signIn(app);
  const s = await staff();
  const key = randomUUID();
  const outbox = app.get(OutboxService);
  await outbox.onModuleDestroy();
  try {
    jest.spyOn(outbox, 'kick').mockImplementationOnce(() => { throw new Error('interrupted'); });
    await force(s, a.id, key).expect(500);
    const fresh = await signIn(app, a.phone);
    await force(s, a.id, key).expect(204);
    expect(await audit(a.id)).toHaveLength(1);
    expect(await pending(a.id)).toHaveLength(1);
    await refresh(fresh.tokens).expect(200);
    await force(await staff(), a.id, key).expect(204);
    expect(await audit(a.id)).toHaveLength(2);
  } finally {
    outbox.onModuleInit();
    outbox.kick();
  }
});

it('delivers after recovery across instances, including legacy and signed-out sockets, sparing a newer login', async () => {
  const a = await signIn(app);
  const actor = await staff();
  const remote = await bootApp({}, { DATABASE_URL: database });
  await remote.listen(0, '127.0.0.1');
  try {
    const active = await connect(a.tokens.accessToken, remote);
    const legacy = await connect(app.get(JwtService).sign({ sub: a.id, roles: ['rider'] }));
    await http().post('/auth/logout').send({ refreshToken: a.tokens.refreshToken }).expect(204);
    const localFan = jest.spyOn(app.get(RealtimeGateway), 'canFanOut').mockReturnValue(false);
    const remoteFan = jest.spyOn(remote.get(RealtimeGateway), 'canFanOut').mockReturnValue(false);
    await force(actor, a.id).expect(204);
    expect(await pending(a.id)).toEqual([{ topic: 'session:disconnect' }]);
    expect(await active.who()).toMatchObject({ id: a.id });
    expect(await legacy.who()).toMatchObject({ id: a.id });
    const fresh = await signIn(app, a.phone);
    const newer = await connect(fresh.tokens.accessToken, remote);
    // Sent by the same dispatcher after the disconnect. A missed room resolves as still connected.
    await db.query("INSERT INTO outbox_events(topic, recipients, payload) VALUES ('logout-probe', ARRAY[$1]::uuid[], '{}')", [a.id]);
    localFan.mockRestore();
    app.get(OutboxService).kick();
    expect(await Promise.all([active.ended, legacy.ended])).toEqual(['io server disconnect', 'io server disconnect']);
    expect(await newer.who()).toMatchObject({ id: a.id });
    await refresh(fresh.tokens).expect(200);
    remoteFan.mockRestore();
  } finally {
    await remote.close();
  }
});

it('rotation first: waits on the family and revokes the newly inserted successor and second phone', async () => {
  const a = await signIn(app);
  const b = await signIn(app, a.phone);
  const s = await staff();
  await using gate = await lockTable(db, 'refresh_tokens', 'SHARE');
  const rotating = refresh(a.tokens).then((r) => r);
  await gate.arrived(1);
  const acting = force(s, a.id).then((r) => r.status);
  await gate.arrived(2);
  const waiting = await db.query<unknown[]>("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'");
  await gate.release();
  const [rotated, status] = await Promise.all([rotating, acting]);
  expect([rotated.status, status]).toEqual([200, 204]);
  await refresh(rotated.body as TokenPair).expect(401);
  await refresh(b.tokens).expect(401);
  expect(waiting).toHaveLength(1);
});

it('locks the smaller family before waiting on the larger one', async () => {
  const a = await signIn(app);
  await signIn(app, a.phone);
  const s = await staff();
  const ids = await db.query<{ family_id: string }[]>('SELECT family_id FROM refresh_tokens WHERE user_id = $1 ORDER BY family_id', [a.id]);
  await using gate = await lockTable(db, 'refresh_tokens', 'ACCESS SHARE');
  await gate.manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [ids[1].family_id]);
  const acting = force(s, a.id).then((r) => r.status);
  await gate.arrived(1);
  const held = await gate.manager.query<unknown[]>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [ids[0].family_id]);
  await gate.release();
  expect(await acting).toBe(204);
  expect(held).toEqual([{ acquired: false }]);
});

it('logout first: blocks refresh, OTP and the duplicate until audit commits, preserving the next login', async () => {
  const a = await signIn(app);
  const s = await staff();
  const key = randomUUID();
  const socket = await connect(a.tokens.accessToken);
  await using gate = await lockTable(db, 'admin_audit_log', 'SHARE');
  const act = () => force(s, a.id, key).then((r) => r.status);
  const acting = act();
  await gate.arrived(1);
  const held = await db.query<unknown[]>(`SELECT c.relname FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
    WHERE l.pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')
    AND l.granted AND l.mode = 'RowShareLock' AND c.relname IN ('staff_users', 'staff_roles', 'users') ORDER BY c.relname`);
  expect(held).toEqual([{ relname: 'staff_roles' }, { relname: 'staff_users' }, { relname: 'users' }]);
  const rotating = refresh(a.tokens).then((r) => r.status);
  const login = signIn(app, a.phone);
  const duplicate = act();
  await gate.arrived(4);
  expect(await socket.who()).toMatchObject({ id: a.id });
  expect(await pending(a.id)).toEqual([]);
  await gate.release();
  const [status, rotation, later, replay] = await Promise.all([acting, rotating, login, duplicate]);
  expect([status, rotation, replay]).toEqual([204, 401, 204]);
  await refresh(later.tokens).expect(200);
  expect(await socket.ended).toBe('io server disconnect');
  expect(await audit(a.id)).toHaveLength(1);
});

it('OTP first: includes a login already issuing its first pair when logout starts', async () => {
  const a = await signIn(app);
  const s = await staff();
  await using gate = await lockTable(db, 'refresh_tokens', 'SHARE');
  const login = signIn(app, a.phone);
  await gate.arrived(1);
  const acting = force(s, a.id).then((r) => r.status);
  await gate.arrived(2);
  await gate.release();
  const [b, status] = await Promise.all([login, acting]);
  expect(status).toBe(204);
  await refresh(b.tokens).expect(401);
  await refresh(a.tokens).expect(401);
});

it('a cached refresh replay gives back the old pair only, with no new ability to rotate', async () => {
  const a = await signIn(app);
  const key = randomUUID();
  const rotate = () => refresh(a.tokens).set('Idempotency-Key', key);
  const first = (await rotate().expect(200)).body as TokenPair;
  const socket = await connect(first.accessToken);
  await force(await staff(), a.id).expect(204);
  expect(await socket.ended).toBe('io server disconnect');
  const replay = (await rotate().expect(200)).body as TokenPair;
  expect(replay.refreshToken === first.refreshToken).toBe(true);
  await refresh(replay).expect(401);
});

it('audits zero live sessions and ignores a different target in the body', async () => {
  const a = await signIn(app);
  const b = await signIn(app);
  await db.query("UPDATE refresh_tokens SET expires_at = now() - interval '1 day' WHERE user_id = $1", [a.id]);
  await force(await staff(), a.id, randomUUID(), { userId: b.id }).expect(204);
  expect(await audit(a.id)).toMatchObject([{ before: { sessions: 0 }, after: { sessions: 0 }, reason: null }]);
  await refresh(b.tokens).expect(200);
  expect(await audit(b.id)).toEqual([]);
});
