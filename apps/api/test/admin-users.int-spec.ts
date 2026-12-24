import { randomUUID } from 'node:crypto';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { type Actor, bootApp, signIn, uniquePhone } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// Staff find a user by phone or id, reveal the phone with a reason, and keep notes (M7.A7a1)
let app: INestApplication<App>;
let db: DataSource;
const { send, sessionFor, superAdmin, staffWith, customRole, staffWithPerms } = staffHelpers(() => app);
const http = () => request(app.getHttpServer());
const sql = <T = unknown>(query: string, params: unknown[] = []) => db.query<T>(query, params);

const ALL = ['users.view', 'users.phone.reveal', 'users.note'];
const staff = () => staffWithPerms(...ALL);
const get = (s: Staff, path: string) => http().get(`/admin/users/${path}`).set('cookie', s.cookie);
const search = (s: Staff, phone: string) => send(s, 'post', '/admin/users/search', { phone });
const reveal = (s: Staff, id: string, body: object = { reason: 'lost phone' }, key?: string) =>
  send(s, 'post', `/admin/users/${id}/phone/reveal`, body, key);
const addNote = (s: Staff, id: string, body: object = { body: 'called back' }, key: string = randomUUID()) =>
  send(s, 'post', `/admin/users/${id}/notes`, body, key);

const audit = (id: string) =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id, action, permission, reason, ip, before, after FROM admin_audit_log
     WHERE target_type = 'user' AND target_id = $1 ORDER BY id`,
    [id],
  );
const notes = (id: string) => sql<{ id: string; body: string }[]>('SELECT id, body FROM user_notes WHERE user_id = $1', [id]);

async function user(): Promise<{ id: string; phone: string }> {
  const phone = await uniquePhone(app);
  const [{ id }] = await sql<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', [phone]);
  return { id, phone };
}
const masked = (phone: string) => `+855 ${phone.slice(4, 6)} *** ${phone.slice(-3)}`;

async function device(userId: string, platform: string, locale: string, at: string): Promise<string> {
  const token = `secret-token-${randomUUID()}`;
  await sql('INSERT INTO device_tokens (token, user_id, platform, locale, updated_at) VALUES ($1, $2, $3, $4, $5)', [
    token,
    userId,
    platform,
    locale,
    at,
  ]);
  return token;
}

type Route = { needs: string[]; ok: number; call: (s: Staff, u: { id: string; phone: string }) => ReturnType<typeof send> };
const ROUTES: Route[] = [
  { needs: ['users.view'], ok: 200, call: (s, u) => search(s, u.phone) },
  { needs: ['users.view'], ok: 200, call: (s, u) => get(s, u.id) },
  { needs: ['users.phone.reveal'], ok: 200, call: (s, u) => reveal(s, u.id) },
  { needs: ['users.view', 'users.note'], ok: 200, call: (s, u) => get(s, `${u.id}/notes`) },
  { needs: ['users.note'], ok: 201, call: (s, u) => addNote(s, u.id) },
];

beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  db = app.get(DataSource);
  await Promise.all(Array.from({ length: 6 }, () => db.query('SELECT 1')));
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => app.close());

describe('finding a user', () => {
  it('answers a phone search and an id read alike: masked phone, devices, never a token', async () => {
    const rider: Actor = await signIn(app);
    await sql(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'driver')`, [rider.id]);
    const other = await user();
    const older = await device(rider.id, 'android', 'km', '2026-01-01T00:00:00Z');
    const newer = await device(rider.id, 'ios', 'en', '2026-02-01T00:00:00Z');
    await device(other.id, 'ios', 'km', '2026-03-01T00:00:00Z');
    const s = await staffWithPerms('users.view');

    const found = await search(s, rider.phone).expect(HttpStatus.OK);
    const read = await get(s, rider.id.toUpperCase()).expect(HttpStatus.OK);
    expect(read.body).toEqual({
      userId: rider.id,
      maskedPhone: masked(rider.phone),
      roles: ['driver', 'rider'],
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) as string,
      devices: [
        { platform: 'ios', locale: 'en', updatedAt: '2026-02-01T00:00:00.000Z' },
        { platform: 'android', locale: 'km', updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
    });
    expect(found.body).toEqual({ user: read.body as object });
    for (const res of [found, read]) {
      expect(res.headers['cache-control']).toBe('no-store');
      for (const secret of [rider.phone.slice(4), older, newer]) expect(res.text).not.toContain(secret);
    }

    const bare = await user();
    expect((await get(s, bare.id).expect(HttpStatus.OK)).body).toMatchObject({ roles: [], devices: [] });
    for (let i = 1; i <= 6; i++) await device(bare.id, 'ios', 'en', `2026-01-0${i}T00:00:00Z`);
    expect(((await get(s, bare.id).expect(HttpStatus.OK)).body as { devices: unknown[] }).devices).toHaveLength(5);
  });

  it('answers no match with null, and refuses bad input without repeating it', async () => {
    const s = await staffWithPerms('users.view');
    expect((await search(s, await uniquePhone(app)).expect(HttpStatus.OK)).body).toEqual({ user: null });
    const bad = await search(s, '012345678').expect(HttpStatus.BAD_REQUEST);
    expect(bad.text).not.toContain('012345678');
    const missing = await get(s, randomUUID()).expect(HttpStatus.NOT_FOUND);
    expect(missing.body).toMatchObject({ message: 'User not found' });
    await get(s, 'not-a-uuid').expect(HttpStatus.BAD_REQUEST);
  });

  it('stops the 61st search of an hour, for that staff member only', async () => {
    const u = await user();
    const s = await staffWithPerms('users.view');
    await app.get(Redis).set(`rl:admin:user-search:${s.id}`, 59, 'EX', 3600);
    await search(s, await uniquePhone(app)).expect(HttpStatus.OK); // a miss counts: misses are how a mask is guessed
    const limited = await search(s, u.phone).expect(HttpStatus.TOO_MANY_REQUESTS);
    const { retryAfter } = limited.body as { retryAfter: number };
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    expect(limited.text).not.toContain(u.id);
    await search(await staffWithPerms('users.view'), u.phone).expect(HttpStatus.OK);
  });
});

describe('access', () => {
  it('refuses each route without any one of its permissions, holding all the others', async () => {
    const u = await user();
    await addNote(await staff(), u.id, { body: 'secret-note-text' }).expect(HttpStatus.CREATED);
    for (const { needs, ok, call } of ROUTES) {
      for (const missing of needs) {
        const refused = await call(await staffWithPerms(...ALL.filter((p) => p !== missing)), u).expect(HttpStatus.FORBIDDEN);
        for (const secret of [u.phone.slice(4), masked(u.phone), 'secret-note-text']) expect(refused.text).not.toContain(secret);
      }
      await call(await staffWithPerms(...needs), u).expect(ok);
    }
  });

  it('needs a staff session, and the CSRF token on every POST', async () => {
    const rider = await signIn(app);
    const s = await staff();
    const paths = ['search', `${rider.id}/phone/reveal`, `${rider.id}/notes`];
    const body = { phone: rider.phone, reason: 'why', body: 'note' };
    for (const path of paths) {
      await http().post(`/admin/users/${path}`).send(body).expect(HttpStatus.UNAUTHORIZED);
      await http().post(`/admin/users/${path}`).set(rider.auth).send(body).expect(HttpStatus.UNAUTHORIZED);
      await http().post(`/admin/users/${path}`).set('cookie', s.cookie).set('idempotency-key', randomUUID()).send(body).expect(HttpStatus.FORBIDDEN);
    }
    for (const path of [rider.id, `${rider.id}/notes`]) {
      await http().get(`/admin/users/${path}`).expect(HttpStatus.UNAUTHORIZED);
      await http().get(`/admin/users/${path}`).set(rider.auth).expect(HttpStatus.UNAUTHORIZED);
    }
    expect(await audit(rider.id)).toEqual([]);
    expect(await notes(rider.id)).toEqual([]);
  });

  it('refuses staff their own linked account, super admin included', async () => {
    for (const s of [await staff(), await superAdmin()]) {
      const own = await user();
      await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, own.id]);
      const again = await sessionFor(s.id);
      for (const id of [own.id, own.id.toUpperCase()]) {
        await get(again, id).expect(HttpStatus.FORBIDDEN);
        await get(again, `${id}/notes`).expect(HttpStatus.FORBIDDEN);
        await addNote(again, id).expect(HttpStatus.FORBIDDEN);
        await reveal(again, id).expect(HttpStatus.FORBIDDEN);
      }
      expect((await search(again, own.phone).expect(HttpStatus.OK)).body).toEqual({ user: null });
      expect(await audit(own.id)).toEqual([]);
      expect(await notes(own.id)).toEqual([]);
    }
  });

  it('refuses a replay once the account is linked to the caller', async () => {
    const u = await user();
    const s = await staff();
    const key = randomUUID();
    await reveal(s, u.id, { reason: 'why' }, key).expect(HttpStatus.OK);
    const noteKey = randomUUID();
    await addNote(s, u.id, { body: 'x' }, noteKey).expect(HttpStatus.CREATED);
    await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, u.id]);
    await reveal(s, u.id, { reason: 'why' }, key).expect(HttpStatus.FORBIDDEN);
    await addNote(s, u.id, { body: 'x' }, noteKey).expect(HttpStatus.FORBIDDEN);
  });

  const writes = [
    { name: 'reveal', permission: 'users.phone.reveal', act: (s: Staff, id: string) => reveal(s, id) },
    { name: 'note', permission: 'users.note', act: (s: Staff, id: string) => addNote(s, id) },
  ];
  it.each(writes.flatMap((w) => ['permission', 'link', 'disabled'].map((change) => ({ ...w, change }))))(
    'rechecks $change for a $name that was waiting',
    async ({ permission, act, change }) => {
      const u = await user();
      const role = await customRole([permission]);
      const s = await staffWith([role]);
      await using gate = await lockTable(db, change === 'permission' ? 'staff_roles' : 'staff_users', 'EXCLUSIVE');
      const acting = act(s, u.id).then((r) => r);
      await gate.arrived(1);
      if (change === 'permission') await gate.manager.query('DELETE FROM staff_role_permissions WHERE role_id = $1', [role]);
      if (change === 'link') await gate.manager.query('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [s.id, u.id]);
      if (change === 'disabled') await gate.manager.query("UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1", [s.id]);
      await gate.release();
      const res = await acting;
      expect(res.status).toBe(change === 'disabled' ? 401 : 403);
      expect(res.text).not.toContain(u.phone.slice(4));
      expect(await audit(u.id)).toEqual([]);
      expect(await notes(u.id)).toEqual([]);
    },
  );
});

describe('revealing a phone', () => {
  it('takes a written reason, audits it without the number, and replays one view', async () => {
    const u = await user();
    const s = await staffWithPerms('users.phone.reveal');
    for (const body of [{}, { reason: '   ' }]) await reveal(s, u.id, body).expect(HttpStatus.BAD_REQUEST);
    expect(await audit(u.id)).toEqual([]);

    const key = randomUUID();
    const act = () => reveal(s, u.id, { reason: '  lost phone  ' }, key).expect(HttpStatus.OK);
    const first = await act();
    expect(first.body).toEqual({ phone: u.phone });
    expect(first.headers['cache-control']).toBe('no-store');
    expect((await act()).body).toEqual(first.body);
    await reveal(s, u.id, { reason: 'another' }, key).expect(HttpStatus.UNPROCESSABLE_ENTITY);
    const rows = await audit(u.id);
    expect(rows).toEqual([
      {
        staff_user_id: s.id, action: 'user.phone_reveal', permission: 'users.phone.reveal', reason: 'lost phone',
        ip: expect.stringContaining('127.0.0.1') as string, before: null, after: null,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(u.phone.slice(4));
    await reveal(s, u.id, { reason: 'lost phone' }, randomUUID()).expect(HttpStatus.OK);
    await reveal(s, u.id).expect(HttpStatus.OK); // no key: a view of its own
    expect(await audit(u.id)).toHaveLength(3);

    const unknown = randomUUID();
    await reveal(s, unknown).expect(HttpStatus.NOT_FOUND);
    expect(await audit(unknown)).toEqual([]);
  });

  it('shows nothing when the audit row cannot be written, then accepts the same key', async () => {
    const u = await user();
    const s = await staff();
    const key = randomUUID();
    jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('unavailable'));
    const failed = await reveal(s, u.id, { reason: 'why' }, key).expect(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(failed.text).not.toContain(u.phone.slice(4));
    expect(await audit(u.id)).toEqual([]);
    expect((await reveal(s, u.id, { reason: 'why' }, key).expect(HttpStatus.OK)).body).toEqual({ phone: u.phone });
    expect(await audit(u.id)).toHaveLength(1);
  });
});

describe('notes', () => {
  it('writes one note for two parallel posts with one key, and audits its id without the text', async () => {
    const u = await user();
    const s = await staffWith([await customRole(['users.note'])], 'Sokha');
    const key = randomUUID();
    await using gate = await lockTable(db, 'admin_audit_log', 'SHARE');
    const act = () => addNote(s, u.id, { body: '  secret-note-text  ' }, key).then((r) => r);
    const racers = [act(), act()];
    await gate.arrived(2);
    await gate.release();
    const [first, second] = await Promise.all(racers);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.body).toEqual({
      id: expect.any(String) as string,
      body: 'secret-note-text',
      authorName: 'Sokha',
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) as string,
    });
    expect(second.body).toEqual(first.body);
    const { id } = first.body as { id: string };
    expect(await notes(u.id)).toEqual([{ id, body: 'secret-note-text' }]);
    const rows = await audit(u.id);
    expect(rows).toMatchObject([{ staff_user_id: s.id, action: 'user.note', permission: 'users.note', reason: null, before: null }]);
    expect(rows[0].after).toEqual({ noteId: id });
    expect(JSON.stringify(rows)).not.toContain('secret-note-text');

    await addNote(s, u.id, { body: 'another' }, key).expect(HttpStatus.UNPROCESSABLE_ENTITY);
    await addNote(s, u.id, { body: 'secret-note-text' }).expect(HttpStatus.CREATED);
    expect(await notes(u.id)).toHaveLength(2);
  });

  it('needs a key, a real body and a real user', async () => {
    const u = await user();
    const s = await staff();
    await send(s, 'post', `/admin/users/${u.id}/notes`, { body: 'x' }).expect(HttpStatus.BAD_REQUEST);
    await addNote(s, u.id, { body: 'x' }, 'bad').expect(HttpStatus.BAD_REQUEST);
    for (const body of ['', '  ', 'x'.repeat(1001), 'a\0b']) await addNote(s, u.id, { body }).expect(HttpStatus.BAD_REQUEST);
    expect(await notes(u.id)).toEqual([]);
    expect(await audit(u.id)).toEqual([]);
    await addNote(s, u.id, { body: 'x'.repeat(1000) }).expect(HttpStatus.CREATED);

    const unknown = randomUUID();
    await addNote(s, unknown).expect(HttpStatus.NOT_FOUND);
    await get(s, `${unknown}/notes`).expect(HttpStatus.NOT_FOUND);
    await get(s, 'not-a-uuid/notes').expect(HttpStatus.BAD_REQUEST);
    expect(await audit(unknown)).toEqual([]);
  });

  it('keeps no note when the audit row cannot be written, then accepts the same key', async () => {
    const u = await user();
    const s = await staff();
    const key = randomUUID();
    jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('unavailable'));
    await addNote(s, u.id, { body: 'kept' }, key).expect(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(await notes(u.id)).toEqual([]);
    await addNote(s, u.id, { body: 'kept' }, key).expect(HttpStatus.CREATED);
    expect(await notes(u.id)).toHaveLength(1);
  });

  it('pages newest first through equal and microsecond-apart times, one user at a time', async () => {
    const u = await user();
    const other = await user();
    const s = await staff();
    const insert = (userId: string, at: string) =>
      sql(`INSERT INTO user_notes (user_id, staff_user_id, body, created_at) VALUES ($1, $2, 'n', $3)`, [userId, s.id, at]);
    for (const at of ['.000001', '.000001', '.000001', '.000002', '.000003']) await insert(u.id, `2026-05-01T00:00:00${at}Z`);
    await insert(other.id, '2026-05-01T00:00:00.000002Z');
    const expected = (await sql<{ id: string }[]>('SELECT id FROM user_notes WHERE user_id = $1 ORDER BY created_at DESC, id DESC', [u.id]))
      .map((n) => n.id);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `&cursor=${cursor}` : '';
      const page = (await get(s, `${u.id}/notes?limit=2${query}`).expect(HttpStatus.OK)).body as {
        items: Record<string, unknown>[];
        nextCursor: string | null;
      };
      for (const item of page.items) expect(Object.keys(item).sort()).toEqual(['authorName', 'body', 'createdAt', 'id']);
      seen.push(...page.items.map((i) => i.id as string));
      cursor = page.nextCursor;
    } while (cursor && seen.length <= expected.length);
    expect(seen).toEqual(expected);

    for (const query of ['cursor=nonsense', 'limit=0', 'limit=101']) await get(s, `${u.id}/notes?${query}`).expect(HttpStatus.BAD_REQUEST);
  });
});
