import type { TokenPair } from '@lern/contracts';
import { HttpStatus, type INestApplication, Logger } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { type ClientRequest, type IncomingMessage, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { VerificationMediaService } from '../src/drivers/verification-media.service';
import { VerificationMediaStore } from '../src/drivers/verification-media.store';
import { OutboxRepository } from '../src/outbox/outbox.repository';
import { type Actor, bootApp, signIn } from './support/actors';
import { lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';

type Media = { id: string; slot: string; state: string; object_key: string; content_type: string; purge_reason: string | null; purge_attempts: number };

const MIB = 1024 * 1024;
let app: INestApplication<App>;
let dir: string;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const route = (attempt: string, slot: string) => `/drivers/me/verification/${attempt}/media/${slot}`;
const file = (key: string) => join(dir, key);

// Synthetic captures: the right magic bytes, random filler
const jpeg = (size = 2048) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(size - 4)]);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(1024)]);
const webp = () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 4, 0, 0]), Buffer.from('WEBPVP8 '), randomBytes(1024)]);
const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(4), Buffer.from(`${brand}mp41`), randomBytes(2048)]);

// A pending driver (applied, never reviewed) whose token carries the driver role
async function driver(): Promise<Actor> {
  const a = await signIn(app);
  await http().post('/drivers/me').set(a.auth).send({ vehicleType: 'moto', plate: 'PP 1A-0001' }).expect(HttpStatus.CREATED);
  const tokens = (await http().post('/auth/refresh').send({ refreshToken: a.tokens.refreshToken }).expect(HttpStatus.OK)).body as TokenPair;
  return { ...a, tokens, auth: { authorization: `Bearer ${tokens.accessToken}` } };
}

// A manual attempt waiting for its capture, opened through the real route
async function open(a: Actor): Promise<string> {
  const res = await http().post('/drivers/me/verification').set(a.auth).expect(HttpStatus.CREATED);
  return (res.body as { id: string }).id;
}

const upload = (a: Actor, attempt: string, slot: string, bytes: Buffer, type: string, key?: string) => {
  const req = http().put(route(attempt, slot)).set(a.auth).set('Content-Type', type);
  return (key ? req.set('Idempotency-Key', key) : req).send(bytes);
};

const media = (attempt: string) =>
  db().query<Media[]>(
    `SELECT id, slot, state, object_key, content_type, purge_reason, purge_attempts FROM verification_media WHERE attempt_id = $1 ORDER BY created_at, id`,
    [attempt],
  );

// Raw HTTP for what supertest can't send: a chunked body without Content-Length, or one left unfinished
function raw(path: string, headers: Record<string, string | number>): { req: ClientRequest; response: Promise<IncomingMessage> } {
  const { port } = (app.getHttpServer() as Server).address() as AddressInfo;
  const req = httpRequest({ host: '127.0.0.1', port, method: 'PUT', path, headers });
  req.on('error', () => undefined); // the server may close the socket while the body is still going out
  return { req, response: new Promise<IncomingMessage>((resolve) => req.once('response', resolve)) };
}

async function text(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

// An upload whose body never finishes: it holds its in-process slots until the client gives up
function stall(a: Actor, attempt: string): ClientRequest {
  const { req } = raw(route(attempt, 'national_id'), { ...a.auth, 'content-type': 'image/jpeg', 'content-length': 4096 });
  req.write(jpeg(16));
  return req;
}

// Polls with empty uploads (they take and release the slots, then answer 400) until one gets `status`
async function probeUntil(a: Actor, attempt: string, status: number): Promise<{ statusCode: number; code?: string }> {
  for (const end = Date.now() + 5000; ; ) {
    const res = await http().put(route(attempt, 'national_id')).set(a.auth).set('Content-Type', 'image/jpeg').send(Buffer.alloc(0));
    if (res.status === status) return res.body as { statusCode: number; code?: string };
    if (Date.now() > end) throw new Error(`never answered ${status} (last ${res.status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lern-media-it-'));
  // Own database: the race gate counts lock waiters, and the sweep scans every row
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), MEDIA_LOCAL_DIR: dir });
  await app.listen(0, '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('PUT /drivers/me/verification/:id/media/:slot', () => {
  it('stores a JPEG privately, binds it to the attempt and answers 204 without a key or URL', async () => {
    const d = await driver();
    const attempt = await open(d);
    const bytes = jpeg();
    const res = await upload(d, attempt, 'national_id', bytes, 'image/jpeg');

    expect(res.status).toBe(HttpStatus.NO_CONTENT);
    expect(res.text).toBe('');
    expect(JSON.stringify(res.headers)).not.toMatch(/verification\/|location/i);
    const rows = await media(attempt);
    expect(rows).toEqual([
      { id: expect.any(String) as string, slot: 'national_id', state: 'active', object_key: expect.stringMatching(new RegExp(`^verification/${attempt}/national_id/[0-9a-f-]{36}$`)) as string, content_type: 'image/jpeg', purge_reason: null, purge_attempts: 0 },
    ]);
    const path = file(rows[0].object_key);
    expect(readFileSync(path)).toEqual(bytes);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    // An active capture is due an hour after its attempt's window closes
    expect(
      await db().query(
        `SELECT m.purge_after = v.expires_at + interval '1 hour' AS due FROM verification_media m JOIN driver_verifications v ON v.id = m.attempt_id WHERE m.id = $1`,
        [rows[0].id],
      ),
    ).toEqual([{ due: true }]);
  });

  it('accepts every allowed type for its slot, stores the sniffed type, and takes exactly the cap', async () => {
    const d = await driver();
    const attempt = await open(d);
    for (const [slot, bytes, type] of [
      ['driving_licence', png(), 'image/png'],
      ['driving_licence', webp(), 'image/webp'],
      ['selfie_video', ftyp('isom'), 'video/mp4'],
      ['selfie_video', ftyp('qt  '), 'video/quicktime'],
      ['national_id', jpeg(5 * MIB), 'image/jpeg; charset=binary'],
    ] as const) {
      expect((await upload(d, attempt, slot, bytes, type)).status).toBe(HttpStatus.NO_CONTENT);
    }
    const active = (await media(attempt)).filter((m) => m.state === 'active');
    expect(active.map((m) => [m.slot, m.content_type]).sort()).toEqual([
      ['driving_licence', 'image/webp'],
      ['national_id', 'image/jpeg'],
      ['selfie_video', 'video/quicktime'],
    ]);
    const big = jpeg(5 * MIB + 1);
    const res = await upload(d, attempt, 'national_id', big, 'image/jpeg');
    expect(res.status).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
    expect(res.body).toEqual({ statusCode: HttpStatus.PAYLOAD_TOO_LARGE, code: 'MEDIA_TOO_LARGE', message: expect.any(String) as string });
  });

  it('replaces a retake of the same slot: the old capture is purged and its file deleted', async () => {
    const d = await driver();
    const attempt = await open(d);
    await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg').expect(HttpStatus.NO_CONTENT);
    const [first] = await media(attempt);
    await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg').expect(HttpStatus.NO_CONTENT);
    const [old, current] = await media(attempt);
    expect([old.id, old.state, old.purge_reason, current.state]).toEqual([first.id, 'purged', 'replaced', 'active']);
    expect(existsSync(file(old.object_key))).toBe(false);
    expect(existsSync(file(current.object_key))).toBe(true);
  });

  it('binds the bytes to the Idempotency-Key: the same bytes replay, other bytes are refused', async () => {
    const d = await driver();
    const attempt = await open(d);
    const key = randomUUID();
    const bytes = jpeg();
    await upload(d, attempt, 'national_id', bytes, 'image/jpeg', key).expect(HttpStatus.NO_CONTENT);
    const replay = await upload(d, attempt, 'national_id', bytes, 'image/jpeg', key);
    expect(replay.status).toBe(HttpStatus.NO_CONTENT);
    const other = await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg', key);
    expect(other.status).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    const rows = await media(attempt);
    expect(rows.map((m) => m.state)).toEqual(['active']);
    expect(readFileSync(file(rows[0].object_key))).toEqual(bytes);
  });

  it('replays a committed upload after its attempt expired', async () => {
    const d = await driver();
    const attempt = await open(d);
    const key = randomUUID();
    const bytes = jpeg();
    await upload(d, attempt, 'national_id', bytes, 'image/jpeg', key).expect(HttpStatus.NO_CONTENT);
    await db().query(`UPDATE driver_verifications SET expires_at = now() - interval '1 second' WHERE id = $1`, [attempt]);
    expect((await upload(d, attempt, 'national_id', bytes, 'image/jpeg', key)).status).toBe(HttpStatus.NO_CONTENT);
    expect((await upload(d, attempt, 'national_id', bytes, 'image/jpeg', randomUUID())).status).toBe(HttpStatus.CONFLICT);
    expect((await media(attempt)).map((m) => m.state)).toEqual(['active']);
  });

  it('keeps a capture whose COMMIT went through when the reply to it was lost', async () => {
    const d = await driver();
    const attempt = await open(d);
    const real = db().transaction.bind(db()) as (...args: unknown[]) => Promise<unknown>;
    // The outbox's 1 s poll opens a transaction too, and would take the one-shot spy below
    const poll = jest.spyOn(app.get(OutboxRepository), 'claim').mockResolvedValue(0);
    const lost = jest.spyOn(db(), 'transaction').mockImplementationOnce(async (...args: unknown[]) => {
      await real(...args);
      throw new Error('connection lost after COMMIT');
    });
    const res = await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg');
    lost.mockRestore();
    poll.mockRestore();

    expect(res.status).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    const rows = await media(attempt);
    expect(rows.map((m) => [m.state, existsSync(file(m.object_key))])).toEqual([['active', true]]);
  });

  describe('refusals', () => {
    it('answers the same 404 for a foreign, an unknown and a malformed attempt id, and leaves the owner untouched', async () => {
      const owner = await driver();
      const other = await driver();
      const attempt = await open(owner);
      const answers = await Promise.all(
        [attempt, randomUUID(), 'not-a-uuid'].map((id) => upload(other, id, 'national_id', jpeg(), 'image/jpeg').then((r) => r)),
      );
      expect(answers.map((r) => r.status)).toEqual([HttpStatus.NOT_FOUND, HttpStatus.NOT_FOUND, HttpStatus.NOT_FOUND]);
      expect(answers[1].body).toEqual(answers[0].body);
      expect(answers[2].body).toEqual(answers[0].body);
      expect(await media(attempt)).toEqual([]);
    });

    it('is 401 without a token, 403 for a rider, 400 for an unknown slot or an empty body', async () => {
      const d = await driver();
      const attempt = await open(d);
      expect((await http().put(route(attempt, 'national_id')).set('Content-Type', 'image/jpeg').send(jpeg())).status).toBe(HttpStatus.UNAUTHORIZED);
      expect((await upload(await signIn(app), attempt, 'national_id', jpeg(), 'image/jpeg')).status).toBe(HttpStatus.FORBIDDEN);
      expect((await upload(d, attempt, 'passport', jpeg(), 'image/jpeg')).status).toBe(HttpStatus.BAD_REQUEST);
      expect((await upload(d, attempt, 'national_id', Buffer.alloc(0), 'image/jpeg')).status).toBe(HttpStatus.BAD_REQUEST);
      expect(await media(attempt)).toEqual([]);
    });

    it('is 415 for a type the slot does not take, and for bytes that are not what they claim', async () => {
      const d = await driver();
      const attempt = await open(d);
      const html = Buffer.from('<!doctype html><script>alert(1)</script>');
      for (const [slot, bytes, type] of [
        ['national_id', ftyp('isom'), 'video/mp4'], // allowed type, wrong slot
        ['national_id', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'],
        ['national_id', png(), 'image/jpeg'], // wrong magic
        ['national_id', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/jpeg'],
        ['national_id', html, 'image/png'],
        ['driving_licence', Buffer.from('%PDF-1.7\n'), 'image/webp'],
        ['selfie_video', ftyp('heic'), 'video/mp4'], // HEIC shares ftyp with MP4
        ['selfie_video', ftyp('avif'), 'video/quicktime'],
        ['selfie_video', ftyp('isom'), 'video/quicktime'], // a real MP4, declared as another type
        ['selfie_video', html, 'video/mp4'],
      ] as const) {
        const res = await upload(d, attempt, slot, bytes, type);
        expect([type, res.status, res.body]).toEqual([
          type,
          HttpStatus.UNSUPPORTED_MEDIA_TYPE,
          { statusCode: HttpStatus.UNSUPPORTED_MEDIA_TYPE, code: 'MEDIA_TYPE_UNSUPPORTED', message: expect.any(String) as string },
        ]);
      }
      expect(await media(attempt)).toEqual([]);
    });

    it('answers a real 413 to an oversize chunked body without Content-Length while the client is still sending', async () => {
      const d = await driver();
      const attempt = await open(d);
      const { req, response } = raw(route(attempt, 'national_id'), { ...d.auth, 'content-type': 'image/jpeg', 'transfer-encoding': 'chunked' });
      let answered = false;
      void response.then(() => (answered = true));
      const piece = jpeg(64 * 1024);
      for (let sent = 0; sent <= 8 * MIB && !answered; sent += piece.length) {
        if (!req.write(piece)) await Promise.race([new Promise((resolve) => req.once('drain', resolve)), response]);
      }
      if (!answered) req.end(); // a server that never stops reading gets the whole body, and fails below instead of hanging
      const res = await response;
      expect(res.statusCode).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
      expect(JSON.parse(await text(res))).toEqual({ statusCode: HttpStatus.PAYLOAD_TOO_LARGE, code: 'MEDIA_TOO_LARGE', message: expect.any(String) as string });
      req.destroy();
      expect(await media(attempt)).toEqual([]);
    });

    it('answers 413 from the declared Content-Length alone, before any body arrives', async () => {
      const d = await driver();
      const attempt = await open(d);
      const { req, response } = raw(route(attempt, 'national_id'), { ...d.auth, 'content-type': 'image/jpeg', 'content-length': 5 * MIB + 1 });
      req.flushHeaders();
      const res = await Promise.race([response, new Promise<undefined>((resolve) => setTimeout(resolve, 2000))]);
      req.destroy();
      expect(res?.statusCode).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
      expect(await media(attempt)).toEqual([]);
    });

    it('is 429 MEDIA_UPLOAD_LIMIT for the 16th upload to one attempt', async () => {
      const d = await driver();
      const attempt = await open(d);
      await db().query(
        `INSERT INTO verification_media (attempt_id, slot, object_key, content_type, state, purged_at)
         SELECT $1::uuid, 'national_id', 'verification/' || $1::text || '/national_id/' || gen_random_uuid(), 'image/jpeg', 'purged', now()
         FROM generate_series(1, 14)`,
        [attempt],
      );
      await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg').expect(HttpStatus.NO_CONTENT);
      const res = await upload(d, attempt, 'driving_licence', jpeg(), 'image/jpeg');
      expect(res.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(res.body).toEqual({ statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'MEDIA_UPLOAD_LIMIT', message: expect.any(String) as string });
      expect((await media(attempt)).filter((m) => m.state === 'active').map((m) => m.slot)).toEqual(['national_id']);
    });

    it('is 409 VERIFICATION_NOT_OPEN for a closed attempt and for a suspended driver, keeping no capture', async () => {
      const d = await driver();
      const attempt = await open(d);
      await db().query(`UPDATE driver_verifications SET expires_at = now() WHERE id = $1`, [attempt]);
      const closed = await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg');
      expect(closed.body).toEqual({ statusCode: HttpStatus.CONFLICT, code: 'VERIFICATION_NOT_OPEN', message: expect.any(String) as string });
      expect(await media(attempt)).toEqual([]);

      const s = await driver();
      const sAttempt = await open(s);
      await db().query(`UPDATE drivers SET verification = 'suspended' WHERE user_id = $1`, [s.id]);
      const suspended = await upload(s, sAttempt, 'national_id', jpeg(), 'image/jpeg');
      expect(suspended.body).toEqual({ statusCode: HttpStatus.CONFLICT, code: 'VERIFICATION_NOT_OPEN', message: expect.any(String) as string });
      const rows = await media(sAttempt);
      expect(rows.map((m) => [m.state, m.purge_reason])).toEqual([['purged', 'orphan']]);
      expect(existsSync(file(rows[0].object_key))).toBe(false);
    });

    it('caps uploads in flight at 2 per driver (429) and 10 per instance (503); an aborted upload frees its slots and keeps nothing', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error');
      const drivers = await Promise.all(Array.from({ length: 6 }, () => driver()));
      const attempts: string[] = [];
      for (const a of drivers) attempts.push(await open(a));
      const [first, ...rest] = drivers;

      const held = [stall(first, attempts[0]), stall(first, attempts[0])];
      expect(await probeUntil(first, attempts[0], HttpStatus.TOO_MANY_REQUESTS)).toEqual({
        statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'MEDIA_UPLOADS_IN_PROGRESS', message: expect.any(String) as string,
      });
      for (let i = 1; i < 5; i++) held.push(stall(rest[i - 1], attempts[i]), stall(rest[i - 1], attempts[i]));
      expect(await probeUntil(rest[4], attempts[5], HttpStatus.SERVICE_UNAVAILABLE)).toEqual({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE, code: 'MEDIA_UPLOADS_BUSY', message: expect.any(String) as string,
      });

      for (const req of held) req.destroy();
      await probeUntil(first, attempts[0], HttpStatus.BAD_REQUEST);
      await probeUntil(rest[4], attempts[5], HttpStatus.BAD_REQUEST);
      expect(await db().query('SELECT count(*)::int AS n FROM verification_media WHERE attempt_id = ANY($1::uuid[])', [attempts])).toEqual([{ n: 0 }]);
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
    });
  });

  // Gate: an exclusive lock on drivers holds each upload at the promotion's FOR UPDATE, after its staging row and file
  // exist. Racers + gate + monitor fit the pool of 10.
  describe('races at the promotion lock', () => {
    beforeAll(() => Promise.all(Array.from({ length: 4 }, () => db().query('SELECT 1'))));

    it('keeps exactly one active capture for two retakes of one slot with distinct keys, and deletes the loser', async () => {
      for (let round = 0; round < 3; round++) {
        const d = await driver();
        const attempt = await open(d);
        await using gate = await lockTable(db(), 'drivers');
        const racing = [jpeg(), jpeg()].map((bytes) => upload(d, attempt, 'national_id', bytes, 'image/jpeg', randomUUID()).then((r) => r));
        await gate.arrived(2);
        const staged = await media(attempt);
        expect(staged.map((m) => m.state)).toEqual(['staging', 'staging']);
        expect(staged.map((m) => existsSync(file(m.object_key)))).toEqual([true, true]);
        await gate.release();

        expect((await Promise.all(racing)).map((r) => r.status)).toEqual([HttpStatus.NO_CONTENT, HttpStatus.NO_CONTENT]);
        const rows = await media(attempt);
        expect(rows.map((m) => m.state).sort()).toEqual(['active', 'purged']);
        expect(rows.find((m) => m.state === 'purged')?.purge_reason).toBe('replaced');
        expect(rows.map((m) => [m.state, existsSync(file(m.object_key))]).sort()).toEqual([['active', true], ['purged', false]]);
      }
    });

    it('keeps one active capture for two sends with one shared key, and deletes the twin it never promoted', async () => {
      const d = await driver();
      const attempt = await open(d);
      const key = randomUUID();
      const bytes = jpeg();
      await using gate = await lockTable(db(), 'drivers');
      const racing = [0, 1].map(() => upload(d, attempt, 'national_id', bytes, 'image/jpeg', key).then((r) => r));
      await gate.arrived(2); // one at the drivers lock, its twin at the first one's uncommitted key claim
      expect((await media(attempt)).map((m) => [m.state, existsSync(file(m.object_key))])).toEqual([['staging', true], ['staging', true]]);
      await gate.release();

      expect((await Promise.all(racing)).map((r) => r.status)).toEqual([HttpStatus.NO_CONTENT, HttpStatus.NO_CONTENT]);
      const rows = await media(attempt);
      expect(rows.map((m) => [m.state, m.purge_reason, existsSync(file(m.object_key))]).sort()).toEqual([
        ['active', null, true],
        ['purged', 'orphan', false],
      ]);
    });

    it('refuses an upload whose attempt expired while it waited for the lock (database clock, not transaction start)', async () => {
      const d = await driver();
      const attempt = await open(d);
      await using gate = await lockTable(db(), 'drivers');
      const racing = upload(d, attempt, 'national_id', jpeg(), 'image/jpeg').then((r) => r);
      await gate.arrived(1);
      expect((await media(attempt)).map((m) => m.state)).toEqual(['staging']);
      await db().query('UPDATE driver_verifications SET expires_at = clock_timestamp() WHERE id = $1', [attempt]);
      await gate.release();

      const res = await racing;
      expect(res.body).toEqual({ statusCode: HttpStatus.CONFLICT, code: 'VERIFICATION_NOT_OPEN', message: expect.any(String) as string });
      const rows = await media(attempt);
      expect(rows.map((m) => m.state)).toEqual(['purged']);
      expect(existsSync(file(rows[0].object_key))).toBe(false);
    });
  });

  describe('purge sweep', () => {
    const seed = (attempt: string, state: string, purgeAfter: string, reason: string | null = null) =>
      db()
        .query<{ id: string; object_key: string }[]>(
          `INSERT INTO verification_media (attempt_id, slot, object_key, content_type, state, purge_after, purge_reason)
           VALUES ($1::uuid, 'national_id', 'verification/' || $1::text || '/national_id/' || gen_random_uuid(), 'image/jpeg', $2, now() + $3::interval, $4)
           RETURNING id, object_key`,
          [attempt, state, purgeAfter, reason],
        )
        .then(async ([row]) => {
          await app.get(VerificationMediaStore).put(row.object_key, jpeg(), 'image/jpeg', AbortSignal.timeout(5000));
          return row;
        });
    const state = (id: string) =>
      db()
        .query<{ state: string; purge_reason: string | null; purge_attempts: number; leased: boolean }[]>(
          `SELECT state, purge_reason, purge_attempts, purge_after > now() + interval '9 minutes' AS leased FROM verification_media WHERE id = $1`,
          [id],
        )
        .then(([row]) => row);

    it('purges due orphans, replaced and expired captures in batches, keeps fresh ones, and retries a failed delete only on a later run', async () => {
      const d = await driver();
      const attempt = await open(d);
      const orphan = await seed(attempt, 'staging', '-1 second');
      const replaced = await seed(attempt, 'purge_pending', '-1 second', 'replaced');
      const expired = await seed(attempt, 'active', '-1 second');
      const fresh = await seed(attempt, 'staging', '14 minutes');
      const failing = await seed(attempt, 'purge_pending', '-2 seconds', 'replaced');
      // More due rows than one batch takes (no files: a missing object counts as deleted)
      await db().query(
        `INSERT INTO verification_media (attempt_id, slot, object_key, content_type, state, purge_after)
         SELECT $1::uuid, 'driving_licence', 'verification/' || $1::text || '/driving_licence/' || gen_random_uuid(), 'image/jpeg', 'staging', now() - interval '1 minute'
         FROM generate_series(1, 250)`,
        [attempt],
      );
      const store = app.get(VerificationMediaStore);
      const real = store.delete.bind(store);
      const deletes = jest.spyOn(store, 'delete').mockImplementation((key, signal) => (key === failing.object_key ? Promise.reject(new Error('store down')) : real(key, signal)));

      await app.get(VerificationMediaService).purgeDue();
      expect(deletes.mock.calls.filter(([key]) => key === failing.object_key)).toHaveLength(1);
      expect(await state(orphan.id)).toMatchObject({ state: 'purged', purge_reason: 'orphan', purge_attempts: 1 });
      expect(await state(replaced.id)).toMatchObject({ state: 'purged', purge_reason: 'replaced', purge_attempts: 1 });
      expect(await state(expired.id)).toMatchObject({ state: 'purged', purge_reason: 'expired', purge_attempts: 1 });
      expect(await state(fresh.id)).toEqual({ state: 'staging', purge_reason: null, purge_attempts: 0, leased: true });
      expect(await state(failing.id)).toEqual({ state: 'purge_pending', purge_reason: 'replaced', purge_attempts: 1, leased: true });
      expect([orphan, replaced, expired, fresh, failing].map((m) => existsSync(file(m.object_key)))).toEqual([false, false, false, true, true]);
      expect(await db().query(`SELECT count(*)::int AS n FROM verification_media WHERE attempt_id = $1 AND slot = 'driving_licence' AND state <> 'purged'`, [attempt])).toEqual([{ n: 0 }]);

      deletes.mockRestore();
      await db().query(`UPDATE verification_media SET purge_after = now() - interval '1 second' WHERE id = $1`, [failing.id]);
      await app.get(VerificationMediaService).purgeDue();
      expect(await state(failing.id)).toMatchObject({ state: 'purged', purge_reason: 'replaced', purge_attempts: 2 });
      expect(existsSync(file(failing.object_key))).toBe(false);
    });

    it('leaves a capture whose put failed staging for the sweep, so a put that still lands later is purged after the grace', async () => {
      const d = await driver();
      const attempt = await open(d);
      const store = app.get(VerificationMediaStore);
      const realPut = store.put.bind(store);
      let late: (() => Promise<void>) | undefined;
      const put = jest.spyOn(store, 'put').mockImplementationOnce((key, bytes, type) => {
        late = () => realPut(key, bytes, type, AbortSignal.timeout(5000));
        return Promise.reject(new Error('socket hang up'));
      });
      const deletes = jest.spyOn(store, 'delete');
      try {
        const res = await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg');
        expect(res.body).toEqual({ statusCode: HttpStatus.SERVICE_UNAVAILABLE, code: 'MEDIA_STORE_UNAVAILABLE', message: expect.any(String) as string });
        const [row] = await media(attempt);
        expect(await state(row.id)).toEqual({ state: 'staging', purge_reason: null, purge_attempts: 0, leased: true });
        expect(deletes).not.toHaveBeenCalled();

        await late!(); // the aborted PUT commits after all, after the 503
        await db().query(`UPDATE verification_media SET purge_after = now() - interval '1 second' WHERE id = $1`, [row.id]);
        await app.get(VerificationMediaService).purgeDue();
        expect(await state(row.id)).toMatchObject({ state: 'purged', purge_reason: 'orphan' });
        expect(existsSync(file(row.object_key))).toBe(false);
      } finally {
        put.mockRestore();
        deletes.mockRestore();
      }
    });

    it('commits each claim before its object is deleted, for a retake and for the sweep', async () => {
      const store = app.get(VerificationMediaStore);
      const real = store.delete.bind(store);
      const seen = new Map<string, unknown[]>();
      // Reads through another pooled connection, so it sees only what the claim committed
      const deletes = jest.spyOn(store, 'delete').mockImplementation(async (key, signal) => {
        const [row] = await db().query<unknown[]>('SELECT state, purge_attempts FROM verification_media WHERE object_key = $1', [key]);
        seen.set(key, [...(seen.get(key) ?? []), row]);
        return real(key, signal);
      });
      try {
        const d = await driver();
        const attempt = await open(d);
        await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg').expect(HttpStatus.NO_CONTENT);
        const [retaken] = await media(attempt);
        await upload(d, attempt, 'national_id', jpeg(), 'image/jpeg').expect(HttpStatus.NO_CONTENT);
        const orphan = await seed(attempt, 'staging', '-1 second');
        await app.get(VerificationMediaService).purgeDue();
        for (const key of [retaken.object_key, orphan.object_key]) {
          expect([key, seen.get(key)]).toEqual([key, [{ state: 'purge_pending', purge_attempts: 1 }]]);
        }
      } finally {
        deletes.mockRestore();
      }
    });

    it('stops a run after a batch in which every delete failed (the store is down), leaving the rest for a later run', async () => {
      const d = await driver();
      const attempt = await open(d);
      await db().query(
        `INSERT INTO verification_media (attempt_id, slot, object_key, content_type, state, purge_after)
         SELECT $1::uuid, 'selfie_video', 'verification/' || $1::text || '/selfie_video/' || gen_random_uuid(), 'video/mp4', 'staging', now() - interval '1 minute'
         FROM generate_series(1, 150)`,
        [attempt],
      );
      const deletes = jest.spyOn(app.get(VerificationMediaStore), 'delete').mockRejectedValue(new Error('store down'));
      try {
        await app.get(VerificationMediaService).purgeDue();
        expect(deletes).toHaveBeenCalledTimes(100);
        expect(
          await db().query(
            `SELECT state, purge_attempts, count(*)::int AS n FROM verification_media WHERE attempt_id = $1 GROUP BY 1, 2 ORDER BY 1`,
            [attempt],
          ),
        ).toEqual([
          { state: 'purge_pending', purge_attempts: 1, n: 100 },
          { state: 'staging', purge_attempts: 0, n: 50 },
        ]);
      } finally {
        deletes.mockRestore();
      }
    });

    it('never leaves an active capture without its file when the sweep takes a staged upload waiting to be promoted', async () => {
      const d = await driver();
      const attempt = await open(d);
      await using gate = await lockTable(db(), 'drivers');
      const racing = upload(d, attempt, 'national_id', jpeg(), 'image/jpeg').then((r) => r);
      await gate.arrived(1);
      const [staged] = await media(attempt);
      await db().query(`UPDATE verification_media SET purge_after = now() - interval '1 second' WHERE id = $1`, [staged.id]);
      await app.get(VerificationMediaService).purgeDue();
      await gate.release();

      expect((await racing).status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect((await media(attempt)).map((m) => [m.state, m.purge_reason, existsSync(file(m.object_key))])).toEqual([['purged', 'orphan', false]]);
    });
  });
});
