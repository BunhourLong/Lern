import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { adminVerificationMediaViewSchema, type TokenPair, type VerificationMediaSlot } from '@lern/contracts';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AdminAuditRepository } from '../src/admin/admin-audit.repository';
import { MEDIA_GRANT_KEY } from '../src/admin/admin-driver-verifications.service';
import { signMediaGrant } from '../src/admin/domain/media-grant';
import { VerificationMediaService } from '../src/drivers/verification-media.service';
import { VerificationMediaStore } from '../src/drivers/verification-media.store';
import { type Actor, bootApp, signIn } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

// Audited staff view of driver captures (M7.A5b1): a short grant bound to the session, then the bytes through the API.
// Captures are uploaded and submitted through the real driver routes, decisions through the real admin routes.
let app: INestApplication<App>;
let dir: string;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const { send, sessionFor, superAdmin, staffWith, customRole, staffWithPerms } = staffHelpers(() => app);
const ROUTE = '/admin/driver-verifications';
const SLOTS = ['national_id', 'driving_licence', 'selfie_video'] as const;
const TYPES = { national_id: 'image/jpeg', driving_licence: 'image/jpeg', selfie_video: 'video/mp4' } as const;

// Synthetic captures: the right magic bytes, random filler
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(1024)]);
const mp4 = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(4), Buffer.from('isommp41'), randomBytes(1024)]);

// A pending driver (applied, never reviewed) whose token carries the driver role
async function driver(): Promise<Actor> {
  const a = await signIn(app);
  await http().post('/drivers/me').set(a.auth).send({ vehicleType: 'moto', plate: 'PP 1A-0001' }).expect(HttpStatus.CREATED);
  const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
  return { ...a, tokens, auth: { authorization: `Bearer ${tokens.accessToken}` } };
}

type Attempt = { d: Actor; id: string; bytes: Record<VerificationMediaSlot, Buffer> };
// An open attempt with all three captures uploaded, not yet submitted
async function captured(): Promise<Attempt> {
  const d = await driver();
  const id = ((await http().post('/drivers/me/verification').set(d.auth).expect(HttpStatus.CREATED)).body as { id: string }).id;
  const bytes = { national_id: jpeg(), driving_licence: jpeg(), selfie_video: mp4() };
  for (const slot of SLOTS) {
    await http().put(`/drivers/me/verification/${id}/media/${slot}`).set(d.auth).set('content-type', TYPES[slot]).send(bytes[slot]).expect(HttpStatus.NO_CONTENT);
  }
  return { d, id, bytes };
}
async function submitted(): Promise<Attempt> {
  const a = await captured();
  await http().post(`/drivers/me/verification/${a.id}/submit`).set(a.d.auth).expect(HttpStatus.OK);
  return a;
}
const approve = async (id: string) => send(await staffWithPerms('drivers.verify'), 'post', `${ROUTE}/${id}/approve`).expect(HttpStatus.OK);
const refuse = async (id: string) => send(await staffWithPerms('drivers.verify'), 'post', `${ROUTE}/${id}/refuse`, { reason: 'blurred' }).expect(HttpStatus.OK);

const viewer = () => staffWithPerms('verification.media.view');
const viewPath = (id: string, slot: string) => `${ROUTE}/${id}/media/${slot}/view`;
const issue = (s: Staff, id: string, slot: string = 'national_id', key?: string) => send(s, 'post', viewPath(id, slot), undefined, key);
async function grantUrl(s: Staff, id: string, slot: VerificationMediaSlot = 'national_id'): Promise<string> {
  const res = await issue(s, id, slot).expect(HttpStatus.OK);
  return adminVerificationMediaViewSchema.parse(res.body).url;
}

// Every content answer as raw bytes, whatever its type
function content(s: Staff | null, url: string, range?: string) {
  const req = http()
    .get(url)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
  if (s) void req.set('cookie', s.cookie);
  if (range) void req.set('range', range);
  return req;
}
// [status, refusal code] of a content answer
async function refusal(req: ReturnType<typeof content>): Promise<[number, string | undefined]> {
  const res = await req;
  return [res.status, (JSON.parse((res.body as Buffer).toString()) as { code?: string }).code];
}
const issued = async (req: ReturnType<typeof issue>): Promise<[number, string | undefined]> => {
  const res = await req;
  return [res.status, (res.body as { code?: string }).code];
};

const audit = (id: string) =>
  sql<Record<string, unknown>[]>(
    `SELECT staff_user_id AS "staffUserId", action, permission, target_type AS "targetType", target_id AS "targetId", reason, ip, before, after
     FROM admin_audit_log WHERE action = 'driver_verification.media_view' AND target_id = $1 ORDER BY id`,
    [id],
  );
const media = async (id: string, slot: VerificationMediaSlot = 'national_id') =>
  (await sql<{ id: string; key: string }[]>(`SELECT id, object_key AS key FROM verification_media WHERE attempt_id = $1 AND slot = $2`, [id, slot]))[0];
const due = (id: string, at: string) => sql(`UPDATE verification_media SET purge_after = now() + $2::interval WHERE attempt_id = $1`, [id, at]);
const dbSeconds = async () => (await sql<{ now: number }[]>('SELECT extract(epoch FROM clock_timestamp())::float8 AS now'))[0].now;

// One submitted attempt for the tests that change nothing about it
let shared: Attempt;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lern-media-view-it-'));
  // Own database: the race gate counts lock waiters, and the sweep scans every row
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), MEDIA_LOCAL_DIR: dir, ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  shared = await submitted();
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('viewing a capture', () => {
  it.each(SLOTS)('grants %s to a holder of verification.media.view and streams exactly the uploaded bytes', async (slot) => {
    const s = await viewer();
    const view = await issue(s, shared.id, slot);
    expect(view.status).toBe(HttpStatus.OK);
    expect(view.headers['cache-control']).toBe('no-store');
    const body = adminVerificationMediaViewSchema.parse(view.body);
    expect(Object.keys(view.body as object).sort()).toEqual(['contentType', 'expiresAt', 'url']);
    expect(body.contentType).toBe(TYPES[slot]);
    expect(body.url.startsWith(`${ROUTE}/${shared.id}/media/${slot}/content?grant=`)).toBe(true);

    const res = await content(s, body.url);
    expect(res.status).toBe(HttpStatus.OK);
    expect(res.body).toEqual(shared.bytes[slot]);
    expect(res.headers).toMatchObject({
      'content-type': TYPES[slot],
      'content-length': String(shared.bytes[slot].length),
      'content-disposition': 'inline',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    });

    const row = await media(shared.id, slot);
    expect((await audit(shared.id)).filter((a) => a.staffUserId === s.id)).toEqual([
      {
        staffUserId: s.id,
        action: 'driver_verification.media_view',
        permission: 'verification.media.view',
        targetType: 'driver_verification',
        targetId: shared.id,
        reason: null,
        ip: expect.stringContaining('127.0.0.1') as string,
        before: null,
        after: { slot, mediaId: row.id },
      },
    ]);
    expect(JSON.stringify([view.body, view.headers, res.headers])).not.toContain(row.key);
  });

  it('lowercases an uppercase attempt id before signing and auditing it', async () => {
    const s = await viewer();
    const url = await grantUrl(s, shared.id.toUpperCase());
    expect(url).toContain(shared.id);
    expect((await content(s, url.replace(shared.id, shared.id.toUpperCase()))).status).toBe(HttpStatus.OK);
    expect((await audit(shared.id)).filter((a) => a.staffUserId === s.id)).toHaveLength(1);
  });

  it('serves one byte range as 206, an unsatisfiable one as 416 and anything else whole', async () => {
    const s = await viewer();
    const url = await grantUrl(s, shared.id, 'selfie_video');
    const whole = shared.bytes.selfie_video;
    const size = whole.length;
    for (const [range, start, end] of [
      ['bytes=0-99', 0, 99],
      ['bytes=100-', 100, size - 1],
      ['bytes=-50', size - 50, size - 1],
    ] as const) {
      const res = await content(s, url, range);
      expect([range, res.status, res.headers['content-range'], res.headers['content-length'], res.headers['content-type']]).toEqual([
        range,
        HttpStatus.PARTIAL_CONTENT,
        `bytes ${start}-${end}/${size}`,
        String(end - start + 1),
        'video/mp4',
      ]);
      expect(res.body).toEqual(whole.subarray(start, end + 1));
    }
    const past = await content(s, url, `bytes=${size}-`);
    expect([past.status, past.headers['content-range']]).toEqual([HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE, `bytes */${size}`]);
    expect((JSON.parse((past.body as Buffer).toString()) as { code: string }).code).toBe('MEDIA_RANGE_UNSATISFIABLE');
    for (const range of ['bytes=0-1,5-9', 'items=0-1', 'items=999999-', 'nonsense']) {
      const res = await content(s, url, range);
      expect([range, res.status, res.headers['content-range']]).toEqual([range, HttpStatus.OK, undefined]);
      expect(res.body).toEqual(whole);
    }
    // One grant, one audit row, however many ranges
    expect((await audit(shared.id)).filter((a) => a.staffUserId === s.id)).toHaveLength(1);
  });

  it('gives the same answer and one audit row for a retried Idempotency-Key', async () => {
    const s = await viewer();
    const key = randomUUID();
    const first = await issue(s, shared.id, 'national_id', key);
    expect(first.status).toBe(HttpStatus.OK);
    const again = await issue(s, shared.id, 'national_id', key);
    expect([again.status, again.body]).toEqual([HttpStatus.OK, first.body]);
    expect((await audit(shared.id)).filter((a) => a.staffUserId === s.id)).toHaveLength(1);
  });

  it('hands out no grant and writes nothing when the audit line fails', async () => {
    const s = await viewer();
    const key = randomUUID();
    jest.spyOn(app.get(AdminAuditRepository), 'append').mockRejectedValueOnce(new Error('audit down'));
    const res = await issue(s, shared.id, 'national_id', key);
    expect(res.status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(res.text).not.toContain('grant=');
    expect((await audit(shared.id)).filter((a) => a.staffUserId === s.id)).toEqual([]);
    expect(await sql('SELECT 1 FROM idempotency_keys WHERE key = $1', [key])).toEqual([]);
  });
});

describe('who may view', () => {
  it('is 401 without a session, 403 without the CSRF token or without verification.media.view', async () => {
    const a = await viewer();
    const url = await grantUrl(a, shared.id);
    expect((await http().post(viewPath(shared.id, 'national_id'))).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await content(null, url)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await http().post(viewPath(shared.id, 'national_id')).set('cookie', a.cookie)).status).toBe(HttpStatus.FORBIDDEN);
    const b = await staffWithPerms('drivers.verify');
    expect((await issue(b, shared.id)).status).toBe(HttpStatus.FORBIDDEN);
    // The guard's refusal, before the grant is even looked at
    expect(await refusal(content(b, url))).toEqual([HttpStatus.FORBIDDEN, undefined]);
    expect((await audit(shared.id)).filter((row) => row.staffUserId === b.id)).toEqual([]);
  });

  it('is 400 for a bad id or slot and 404 for an unknown attempt', async () => {
    const s = await viewer();
    for (const [id, slot] of [
      ['not-a-uuid', 'national_id'],
      [shared.id, 'passport'],
    ]) {
      expect([id, slot, (await issue(s, id, slot)).status]).toEqual([id, slot, HttpStatus.BAD_REQUEST]);
      expect([id, slot, (await content(s, `${ROUTE}/${id}/media/${slot}/content?grant=x`)).status]).toEqual([id, slot, HttpStatus.BAD_REQUEST]);
    }
    const unknown = randomUUID();
    expect((await issue(s, unknown)).status).toBe(HttpStatus.NOT_FOUND);
    expect(await audit(unknown)).toEqual([]);
  });

  it('keeps staff off their own driver account, at the grant and at every read of the bytes', async () => {
    const sa = await superAdmin();
    const url = await grantUrl(sa, shared.id);
    const before = await audit(shared.id);
    await sql('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [sa.id, shared.d.id]);
    try {
      expect(await issued(issue(sa, shared.id))).toEqual([HttpStatus.FORBIDDEN, undefined]);
      expect(await refusal(content(sa, url))).toEqual([HttpStatus.FORBIDDEN, undefined]);
      expect(await audit(shared.id)).toEqual(before);
    } finally {
      await sql('UPDATE staff_users SET linked_user_id = NULL WHERE id = $1', [sa.id]);
    }
    expect((await content(sa, url)).status).toBe(HttpStatus.OK);
  });

  it('stops at the next range once the permission, the session or the account is gone', async () => {
    const mediaRole = await customRole(['verification.media.view']);
    // Keeps drivers.verify: losing the view permission alone must stop the playback
    const s = await staffWith([mediaRole, await customRole(['drivers.verify'])]);
    const url = await grantUrl(s, shared.id, 'selfie_video');
    expect((await content(s, url, 'bytes=0-9')).status).toBe(HttpStatus.PARTIAL_CONTENT);
    await sql('DELETE FROM staff_role_assignments WHERE staff_user_id = $1 AND role_id = $2', [s.id, mediaRole]);
    expect((await content(s, url, 'bytes=10-19')).status).toBe(HttpStatus.FORBIDDEN);

    const revoked = await viewer();
    const revokedUrl = await grantUrl(revoked, shared.id);
    await sql('UPDATE staff_sessions SET revoked_at = now() WHERE id = $1', [revoked.sessionId]);
    expect((await content(revoked, revokedUrl)).status).toBe(HttpStatus.UNAUTHORIZED);

    const disabled = await viewer();
    const disabledUrl = await grantUrl(disabled, shared.id);
    await sql(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [disabled.id]);
    expect((await content(disabled, disabledUrl)).status).toBe(HttpStatus.UNAUTHORIZED);
  });

  // The guard passed with the role; the issue re-reads it after its own locks
  it.each([
    ['permission is taken away', 'DELETE FROM staff_role_assignments WHERE staff_user_id = $1', HttpStatus.FORBIDDEN],
    ['account is disabled', `UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, HttpStatus.UNAUTHORIZED],
  ])('grants nothing when the %s while the request waits', async (_name, change, status) => {
    const s = await viewer();
    // EXCLUSIVE lets the guard's reads through and holds lockActor's FOR SHARE
    await using gate = await lockTable(db(), 'staff_users', 'EXCLUSIVE');
    const pending = issue(s, shared.id).then((r) => r);
    await gate.arrived(1);
    await gate.manager.query(change, [s.id]);
    await gate.release();
    expect((await pending).status).toBe(status);
    expect((await audit(shared.id)).filter((a) => a.staffUserId === s.id)).toEqual([]);
  });
});

describe('the grant', () => {
  it('works only as issued: for that staff member, session, attempt and slot', async () => {
    const roleId = await customRole(['verification.media.view']);
    const a = await staffWith([roleId]);
    const url = await grantUrl(a, shared.id);
    const [path, grant] = url.split('?grant=');
    const [mediaId, exp, sig] = grant.split('.');
    const other = await submitted();
    const invalid = [HttpStatus.FORBIDDEN, 'MEDIA_GRANT_INVALID'];
    for (const [name, query] of [
      ['missing', ''],
      ['empty', '?grant='],
      ['repeated', `?grant=${grant}&grant=${grant}`],
      ['garbage', '?grant=garbage'],
      ['changed exp', `?grant=${mediaId}.${Number(exp) + 60}.${sig}`],
      ['changed media id', `?grant=${randomUUID()}.${exp}.${sig}`],
      ['changed signature', `?grant=${mediaId}.${exp}.${sig.startsWith('A') ? 'B' : 'A'}${sig.slice(1)}`],
    ]) {
      expect([name, await refusal(content(a, path + query))]).toEqual([name, invalid]);
    }
    expect(await refusal(content(await staffWith([roleId]), url))).toEqual(invalid);
    expect(await refusal(content(await sessionFor(a.id), url))).toEqual(invalid);
    expect(await refusal(content(a, url.replace('/national_id/', '/driving_licence/')))).toEqual(invalid);
    expect(await refusal(content(a, url.replace(shared.id, other.id)))).toEqual(invalid);
    // A forged grant learns nothing about the attempt
    expect(await refusal(content(a, url.replace(shared.id, randomUUID())))).toEqual(invalid);
    expect((await content(a, url)).status).toBe(HttpStatus.OK);
  });

  it('lasts 120 s by the database clock', async () => {
    const s = await viewer();
    const before = await dbSeconds();
    const res = await issue(s, shared.id).expect(HttpStatus.OK);
    const view = adminVerificationMediaViewSchema.parse(res.body);
    const exp = Date.parse(view.expiresAt) / 1000;
    expect(Math.abs(exp - before - 120)).toBeLessThanOrEqual(2);
    expect(view.url.split('?grant=')[1].split('.')[1]).toBe(String(exp));

    const subject = { staffUserId: s.id, sessionId: s.sessionId, attemptId: shared.id, slot: 'national_id' as const };
    const current = (await media(shared.id)).id;
    const key = app.get<Buffer>(MEDIA_GRANT_KEY);
    const at = async (offset: number, mediaId = current) =>
      `${view.url.split('?')[0]}?grant=${signMediaGrant(subject, { mediaId, expSec: Math.floor(await dbSeconds()) + offset }, key)}`;
    expect(await refusal(content(s, await at(-1)))).toEqual([HttpStatus.FORBIDDEN, 'MEDIA_GRANT_EXPIRED']);
    expect((await content(s, await at(30))).status).toBe(HttpStatus.OK);
    // Well signed, but for a capture the slot no longer holds
    expect(await refusal(content(s, await at(30, randomUUID())))).toEqual([HttpStatus.GONE, 'MEDIA_GONE']);
  });
});

describe('lifecycle of a capture', () => {
  it('is 409 before the driver submits, and after the attempt expired unsubmitted', async () => {
    const { id } = await captured();
    const s = await viewer();
    const notSubmitted = [HttpStatus.CONFLICT, 'MEDIA_NOT_SUBMITTED'];
    expect(await issued(issue(s, id))).toEqual(notSubmitted);
    await sql(`UPDATE driver_verifications SET status = 'expired' WHERE id = $1`, [id]);
    expect(await issued(issue(s, id))).toEqual(notSubmitted);
    expect(await audit(id)).toEqual([]);
  });

  it('ends viewing at once on approval, before any sweep', async () => {
    const { id } = await submitted();
    const s = await viewer();
    const url = await grantUrl(s, id);
    await approve(id);
    const gone = [HttpStatus.GONE, 'MEDIA_GONE'];
    expect(await issued(issue(s, id))).toEqual(gone);
    expect(await refusal(content(s, url))).toEqual(gone);
    // The decision alone ends it, not only the purge deadline it set
    await due(id, '1 day');
    expect(await issued(issue(s, id))).toEqual(gone);
    expect(await refusal(content(s, url))).toEqual(gone);
    expect(await audit(id)).toHaveLength(1);
  });

  it('keeps a refused capture viewable until its purge is due', async () => {
    const { id, bytes } = await submitted();
    const s = await viewer();
    await refuse(id);
    const url = await grantUrl(s, id);
    expect((await content(s, url)).body).toEqual(bytes.national_id);
    await due(id, '-1 second');
    const gone = [HttpStatus.GONE, 'MEDIA_GONE'];
    expect(await issued(issue(s, id))).toEqual(gone);
    expect(await refusal(content(s, url))).toEqual(gone);
    await app.get(VerificationMediaService).purgeDue();
    expect(await issued(issue(s, id))).toEqual(gone);
    expect(await refusal(content(s, url))).toEqual(gone);
  });

  it('is 410 when the object is gone behind the row, 503 without the key when the store fails', async () => {
    const { id } = await submitted();
    const s = await viewer();
    const url = await grantUrl(s, id);
    const { key } = await media(id);
    jest.spyOn(app.get(VerificationMediaStore), 'get').mockRejectedValueOnce(new Error(`store exploded on ${key}`));
    const down = await content(s, url);
    expect(down.status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect((JSON.parse((down.body as Buffer).toString()) as { code: string }).code).toBe('MEDIA_STORE_UNAVAILABLE');
    expect((down.body as Buffer).toString()).not.toContain(key);
    rmSync(join(dir, key));
    expect(await refusal(content(s, url))).toEqual([HttpStatus.GONE, 'MEDIA_GONE']);
  });
});
