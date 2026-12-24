import { DRIVER_UPDATED_EVENT, driverVerificationAttemptSchema, type TokenPair } from '@lern/contracts';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { VerificationMediaService } from '../src/drivers/verification-media.service';
import { VerificationMediaStore } from '../src/drivers/verification-media.store';
import { type Actor, bootApp, signIn } from './support/actors';
import { holdLock } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { type Staff, staffHelpers } from './support/staff';

let app: INestApplication<App>;
let dir: string;
let staff: Staff;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);
const sql = <T = unknown>(query: string, params: unknown[] = []) => db().query<T>(query, params);
const { send, staffWithPerms } = staffHelpers(() => app);
const ROUTE = '/drivers/me/verification';
const SLOTS = ['national_id', 'driving_licence', 'selfie_video'] as const;
type Slot = (typeof SLOTS)[number];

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

const start = (a: Actor) => http().post(ROUTE).set(a.auth);
async function open(a: Actor): Promise<string> {
  return ((await start(a).expect(HttpStatus.CREATED)).body as { id: string }).id;
}

const upload = (a: Actor, attempt: string, slot: Slot) =>
  http()
    .put(`${ROUTE}/${attempt}/media/${slot}`)
    .set(a.auth)
    .set('Content-Type', slot === 'selfie_video' ? 'video/mp4' : 'image/jpeg')
    .send(slot === 'selfie_video' ? mp4() : jpeg());

// Out of order on purpose: submit takes the captures in any order
async function capture(a: Actor, attempt: string, slots: readonly Slot[] = ['selfie_video', 'national_id', 'driving_licence']) {
  for (const slot of slots) await upload(a, attempt, slot).expect(HttpStatus.NO_CONTENT);
}

async function ready() {
  const d = await driver();
  const id = await open(d);
  await capture(d, id);
  return { d, id };
}

const submit = (a: Actor, id: string, body?: object, key?: string) => {
  const req = http().post(`${ROUTE}/${id}/submit`).set(a.auth);
  if (key) void req.set('Idempotency-Key', key);
  return body === undefined ? req : req.send(body);
};

const attempt = async (id: string) =>
  (await sql<{ status: string; qr: string | null }[]>('SELECT status, licence_qr_text AS qr FROM driver_verifications WHERE id = $1', [id]))[0];
const media = (id: string) =>
  sql<{ id: string; slot: string; state: string; due: string | null; reason: string | null; key: string }[]>(
    `SELECT id, slot, state, purge_after::text AS due, purge_reason AS reason, object_key AS key
     FROM verification_media WHERE attempt_id = $1 ORDER BY slot, created_at`,
    [id],
  );
// [slot, state, purge_after] of every capture row
const captures = async (id: string) => (await media(id)).map((m) => [m.slot, m.state, m.due]);
const HELD = [
  ['driving_licence', 'active', null],
  ['national_id', 'active', null],
  ['selfie_video', 'active', null],
];
const files = async (id: string) => (await media(id)).map((m) => existsSync(join(dir, m.key)));
// Every outbox row written for the driver, kept by a trigger: the publisher deletes the row itself
const announced = (a: Actor) => sql('SELECT topic, payload FROM outbox_log WHERE $1 = ANY(recipients)', [a.id]);
const ONE_NUDGE = [{ topic: DRIVER_UPDATED_EVENT, payload: {} }];
const purgeDue = () => app.get(VerificationMediaService).purgeDue();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lern-submit-it-'));
  // Own database: the race gates count lock waiters, and the sweep scans every row
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase(), MEDIA_LOCAL_DIR: dir, ADMIN_ENABLED: true, STAFF_MFA_PROVIDER: 'dev' });
  await app.listen(0, '127.0.0.1');
  await sql('CREATE TABLE outbox_log (topic text, recipients uuid[], payload jsonb)');
  await sql(`CREATE FUNCTION log_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO outbox_log VALUES (NEW.topic, NEW.recipients, NEW.payload); RETURN NEW; END $$`);
  await sql('CREATE TRIGGER outbox_log AFTER INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION log_outbox()');
  staff = await staffWithPerms('drivers.verify');
});

afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('POST /drivers/me/verification/:id/submit', () => {
  it('submits three captures uploaded out of order with no body: held for review and announced once', async () => {
    const { d, id } = await ready();
    const res = await submit(d, id);

    expect(res.status).toBe(HttpStatus.OK);
    const body = driverVerificationAttemptSchema.parse(res.body);
    expect(Object.keys(res.body as object).sort()).toEqual(Object.keys(body).sort());
    expect(body).toMatchObject({ id, status: 'submitted', decisionReason: null });
    expect(await attempt(id)).toEqual({ status: 'submitted', qr: null });
    expect(await captures(id)).toEqual(HELD);
    expect(await announced(d)).toEqual(ONE_NUDGE);
    expect((await http().get(ROUTE).set(d.auth).expect(HttpStatus.OK)).body).toEqual(res.body);
    // A submitted attempt never expires: its captures outlive the capture window
    await sql(`UPDATE driver_verifications SET expires_at = now() - interval '2 hours' WHERE id = $1`, [id]);
    await purgeDue();
    expect(await files(id)).toEqual([true, true, true]);
  });

  it('takes an empty object, and stores the licence QR text without ever showing it to the driver', async () => {
    const empty = await ready();
    expect((await submit(empty.d, empty.id, {})).status).toBe(HttpStatus.OK);
    expect(await attempt(empty.id)).toEqual({ status: 'submitted', qr: null });

    const { d, id } = await ready();
    const licenceQrText = 'KHM-DL|0123456789|សុខ ដារា|1990-01-01';
    const key = randomUUID();
    const answers = [
      await submit(d, id, { licenceQrText }, key),
      await submit(d, id, { licenceQrText }, key),
      await submit(d, id, { licenceQrText }),
      await http().get(ROUTE).set(d.auth),
    ];
    expect(answers.map((r) => r.status)).toEqual([HttpStatus.OK, HttpStatus.OK, HttpStatus.CONFLICT, HttpStatus.OK]);
    for (const res of answers) expect(res.text).not.toContain('0123456789');
    expect(await attempt(id)).toEqual({ status: 'submitted', qr: licenceQrText });
    expect(await announced(d)).toEqual(ONE_NUDGE);
  });

  it('answers 400 to a bad body and changes nothing', async () => {
    const { d, id } = await ready();
    const before = await captures(id);
    for (const body of [
      { licenceQrText: 'x'.repeat(2049) },
      { licenceQrText: '' },
      { licenceQrText: 'a\u0000b' },
      { licenceQrText: 'a\nb' },
      { licenceQrText: 5 },
      { licenceQrText: null },
      { mediaIds: [] },
    ]) {
      expect([body, (await submit(d, id, body)).status]).toEqual([body, HttpStatus.BAD_REQUEST]);
    }
    expect(await attempt(id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await captures(id)).toEqual(before);
    expect(await announced(d)).toEqual([]);
  });

  it('is 409 VERIFICATION_MEDIA_INCOMPLETE with the missing slots, counting only this attempt, and changes nothing', async () => {
    await ready(); // another driver's captures count for nobody else
    const d = await driver();
    const id = await open(d);
    const incomplete = (missing: string[]) => ({
      statusCode: HttpStatus.CONFLICT,
      code: 'VERIFICATION_MEDIA_INCOMPLETE',
      message: expect.any(String) as string,
      missing,
    });
    const none = await submit(d, id, { licenceQrText: 'q' });
    expect([none.status, none.body]).toEqual([HttpStatus.CONFLICT, incomplete([...SLOTS])]);

    await capture(d, id, ['selfie_video']);
    const before = await captures(id);
    expect((await submit(d, id)).body).toEqual(incomplete(['national_id', 'driving_licence']));
    expect(await attempt(id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await captures(id)).toEqual(before);
    expect(await announced(d)).toEqual([]);
  });

  it('answers the same 404 for a foreign, an unknown and a malformed attempt id, and leaves the owner untouched', async () => {
    const owner = await ready();
    const other = await ready();
    const before = await captures(owner.id);
    const answers = [];
    for (const id of [owner.id, randomUUID(), 'not-a-uuid']) answers.push(await submit(other.d, id, { licenceQrText: 'forged' }));

    expect(answers.map((r) => r.status)).toEqual([HttpStatus.NOT_FOUND, HttpStatus.NOT_FOUND, HttpStatus.NOT_FOUND]);
    expect(answers[0].body).toMatchObject({ message: 'Verification attempt not found' });
    expect(answers[1].body).toEqual(answers[0].body);
    expect(answers[2].body).toEqual(answers[0].body);
    expect(await attempt(owner.id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await attempt(other.id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await captures(owner.id)).toEqual(before);
    expect(await announced(owner.d)).toEqual([]);
    expect(await announced(other.d)).toEqual([]);
  });

  it('is 401 without a token and 403 for a rider', async () => {
    const { id } = await ready();
    expect((await http().post(`${ROUTE}/${id}/submit`)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await submit(await signIn(app), id)).status).toBe(HttpStatus.FORBIDDEN);
    expect(await attempt(id)).toEqual({ status: 'pending_capture', qr: null });
  });

  it('is 409 VERIFICATION_NOT_OPEN with the verification of a driver who is not pending', async () => {
    const { d, id } = await ready();
    await sql(`UPDATE drivers SET verification = 'suspended' WHERE user_id = $1`, [d.id]);
    const res = await submit(d, id);
    expect([res.status, res.body]).toEqual([
      HttpStatus.CONFLICT,
      { statusCode: HttpStatus.CONFLICT, code: 'VERIFICATION_NOT_OPEN', message: expect.any(String) as string, verification: 'suspended' },
    ]);
    expect(await attempt(id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await announced(d)).toEqual([]);
  });

  it('is 409 VERIFICATION_NOT_OPEN with the attempt when it is expired, submitted or decided', async () => {
    const notOpen = (id: string, status: string) => ({
      statusCode: HttpStatus.CONFLICT,
      code: 'VERIFICATION_NOT_OPEN',
      message: expect.any(String) as string,
      attempt: expect.objectContaining({ id, status }) as unknown,
    });
    // Expired with captures missing: closed is the answer, not incomplete
    const d = await driver();
    const id = await open(d);
    await sql('UPDATE driver_verifications SET expires_at = now() WHERE id = $1', [id]);
    expect((await submit(d, id)).body).toEqual(notOpen(id, 'expired'));
    expect(await attempt(id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await announced(d)).toEqual([]);

    const done = await ready();
    await submit(done.d, done.id).expect(HttpStatus.OK);
    expect((await submit(done.d, done.id, { licenceQrText: 'late' })).body).toEqual(notOpen(done.id, 'submitted'));
    expect(await attempt(done.id)).toEqual({ status: 'submitted', qr: null });

    await send(staff, 'post', `/admin/driver-verifications/${done.id}/refuse`, { reason: 'Blurred' }).expect(HttpStatus.OK);
    expect((await submit(done.d, done.id)).body).toEqual(notOpen(done.id, 'rejected'));
  });

  it('replays the same Idempotency-Key without a second effect', async () => {
    const { d, id } = await ready();
    const key = randomUUID();
    const first = await submit(d, id, undefined, key);
    const again = await submit(d, id, undefined, key);
    expect([first.status, again.status]).toEqual([HttpStatus.OK, HttpStatus.OK]);
    expect(again.body).toEqual(first.body);
    expect(await announced(d)).toEqual(ONE_NUDGE);
  });

  it('neither spends nor resets the five attempts a day', async () => {
    const d = await driver();
    await sql(
      `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, expires_at)
       SELECT $1, 'manual', 'expired', '{"gesture": "nod", "digits": "0429"}', now() FROM generate_series(1, 3)`,
      [d.id],
    );
    // The fourth and fifth attempts of the day, each submitted and refused
    for (let i = 0; i < 2; i++) {
      const id = await open(d);
      await capture(d, id);
      await submit(d, id).expect(HttpStatus.OK);
      await send(staff, 'post', `/admin/driver-verifications/${id}/refuse`, { reason: 'Blurred' }).expect(HttpStatus.OK);
    }
    expect((await start(d)).status).toBe(HttpStatus.TOO_MANY_REQUESTS);
  });
});

describe('retention after the decision (M7.D1 A3)', () => {
  // [state, reason, days from the decision until the purge is due]
  const retention = (id: string) =>
    sql(
      `SELECT m.state, m.purge_reason AS reason, extract(epoch FROM m.purge_after - v.decided_at)::float / 86400 AS days
       FROM verification_media m JOIN driver_verifications v ON v.id = m.attempt_id WHERE v.id = $1`,
      [id],
    );
  const three = (row: object) => [row, row, row];

  async function submitted() {
    const { d, id } = await ready();
    await submit(d, id).expect(HttpStatus.OK);
    return { d, id };
  }

  it('makes approved captures due at once, and the sweep deletes their files', async () => {
    const { id } = await submitted();
    await send(staff, 'post', `/admin/driver-verifications/${id}/approve`).expect(HttpStatus.OK);
    expect(await retention(id)).toEqual(three({ state: 'active', reason: 'approved', days: 0 }));
    expect(await files(id)).toEqual([true, true, true]);

    await purgeDue();
    expect((await media(id)).map((m) => [m.state, m.reason])).toEqual(three(['purged', 'approved']));
    expect(await files(id)).toEqual([false, false, false]);
  });

  it('keeps refused captures for seven days, then deletes them even after the worker was away', async () => {
    const { id } = await submitted();
    await send(staff, 'post', `/admin/driver-verifications/${id}/refuse`, { reason: 'Blurred' }).expect(HttpStatus.OK);
    expect(await retention(id)).toEqual(three({ state: 'active', reason: 'rejected', days: 7 }));
    await purgeDue();
    expect(await files(id)).toEqual([true, true, true]);

    // The deadline passed while nothing swept: the next run still finds the rows. The store is down for that one.
    await sql(`UPDATE verification_media SET purge_after = now() - interval '2 days' WHERE attempt_id = $1`, [id]);
    const down = jest.spyOn(app.get(VerificationMediaStore), 'delete').mockRejectedValue(new Error('store down'));
    try {
      await purgeDue();
    } finally {
      down.mockRestore();
    }
    expect(await files(id)).toEqual([true, true, true]);
    await sql(`UPDATE verification_media SET purge_after = now() - interval '1 second' WHERE attempt_id = $1`, [id]);
    await purgeDue();
    expect((await media(id)).map((m) => [m.state, m.reason])).toEqual(three(['purged', 'rejected']));
    expect(await files(id)).toEqual([false, false, false]);
  });
});

// Gate: the driver's own row FOR UPDATE, which every verification writer takes first. Each racer is seen waiting before
// the next starts, so the queue order is the start order.
describe('races', () => {
  beforeAll(() => Promise.all(Array.from({ length: 4 }, () => sql('SELECT 1'))));
  const holdDriver = (a: Actor) => holdLock(db(), 'SELECT 1 FROM drivers WHERE user_id = $1 FOR UPDATE', [a.id]);

  it('submit, then a retake: the retake is refused and purged, the three submitted captures stay', async () => {
    const { d, id } = await ready();
    const originals = (await media(id)).map((m) => m.id);
    await using gate = await holdDriver(d);
    const submitting = submit(d, id).then((r) => r);
    await gate.arrived(1);
    const retaking = upload(d, id, 'national_id').then((r) => r);
    await gate.arrived(2);
    await gate.release();

    expect((await submitting).status).toBe(HttpStatus.OK);
    const retake = await retaking;
    expect([retake.status, (retake.body as { code: string }).code]).toEqual([HttpStatus.CONFLICT, 'VERIFICATION_NOT_OPEN']);
    const rows = await media(id);
    expect(rows.filter((m) => m.state === 'active').map((m) => [m.id, m.due])).toEqual(originals.map((m) => [m, null]));
    expect(rows.filter((m) => !originals.includes(m.id)).map((m) => [m.state, existsSync(join(dir, m.key))])).toEqual([['purged', false]]);
  });

  it('a retake, then submit: both succeed with the new capture held and the replaced one purged', async () => {
    const { d, id } = await ready();
    const replaced = (await media(id)).find((m) => m.slot === 'national_id')!;
    await using gate = await holdDriver(d);
    const retaking = upload(d, id, 'national_id').then((r) => r);
    await gate.arrived(1);
    const submitting = submit(d, id).then((r) => r);
    await gate.arrived(2);
    await gate.release();

    expect((await retaking).status).toBe(HttpStatus.NO_CONTENT);
    expect((await submitting).status).toBe(HttpStatus.OK);
    const rows = await media(id);
    expect(rows.filter((m) => m.state === 'active').map((m) => [m.slot, m.due])).toEqual(HELD.map(([slot]) => [slot, null]));
    expect(rows.filter((m) => m.state !== 'active').map((m) => [m.id, m.state, m.reason])).toEqual([[replaced.id, 'purged', 'replaced']]);
    expect(existsSync(join(dir, replaced.key))).toBe(false);
  });

  it('lets one of two submits with distinct keys win', async () => {
    const { d, id } = await ready();
    await using gate = await holdDriver(d);
    const first = submit(d, id, { licenceQrText: 'first' }, randomUUID()).then((r) => r);
    await gate.arrived(1);
    const second = submit(d, id, { licenceQrText: 'second' }, randomUUID()).then((r) => r);
    await gate.arrived(2);
    await gate.release();

    expect([(await first).status, (await second).status]).toEqual([HttpStatus.OK, HttpStatus.CONFLICT]);
    expect((await second).body).toMatchObject({ code: 'VERIFICATION_NOT_OPEN', attempt: { id, status: 'submitted' } });
    expect(await attempt(id)).toEqual({ status: 'submitted', qr: 'first' });
    expect(await announced(d)).toEqual(ONE_NUDGE);
  });

  it('answers two submits with one shared key alike, with one effect', async () => {
    const { d, id } = await ready();
    const key = randomUUID();
    await using gate = await holdDriver(d);
    const first = submit(d, id, undefined, key).then((r) => r);
    await gate.arrived(1);
    const second = submit(d, id, undefined, key).then((r) => r); // waits at the first one's uncommitted key claim
    await gate.arrived(2);
    await gate.release();

    expect([(await first).status, (await second).status]).toEqual([HttpStatus.OK, HttpStatus.OK]);
    expect((await second).body).toEqual((await first).body);
    expect(await announced(d)).toEqual(ONE_NUDGE);
  });

  it('refuses a submit whose attempt expired while it waited for the lock (database clock, not transaction start)', async () => {
    const { d, id } = await ready();
    await using gate = await holdDriver(d);
    const submitting = submit(d, id, { licenceQrText: 'q' }).then((r) => r);
    await gate.arrived(1);
    await sql('UPDATE driver_verifications SET expires_at = clock_timestamp() WHERE id = $1', [id]);
    const before = await captures(id);
    await gate.release();

    const res = await submitting;
    expect([res.status, res.body]).toMatchObject([HttpStatus.CONFLICT, { code: 'VERIFICATION_NOT_OPEN', attempt: { id, status: 'expired' } }]);
    expect(await attempt(id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await captures(id)).toEqual(before);
    expect(await announced(d)).toEqual([]);
  });

  it('never submits a capture the sweep is claiming: the submit waits for the claim and reports the slot missing', async () => {
    const { d, id } = await ready();
    const claimed = (await media(id)).find((m) => m.slot === 'driving_licence')!;
    await using gate = await holdLock(db(), `UPDATE verification_media SET state = 'purge_pending' WHERE id = $1`, [claimed.id]);
    const submitting = submit(d, id).then((r) => r);
    await gate.arrived(1);
    await gate.release();

    const res = await submitting;
    expect([res.status, res.body]).toMatchObject([HttpStatus.CONFLICT, { code: 'VERIFICATION_MEDIA_INCOMPLETE', missing: ['driving_licence'] }]);
    expect(await attempt(id)).toEqual({ status: 'pending_capture', qr: null });
    expect(await announced(d)).toEqual([]);
  });
});
