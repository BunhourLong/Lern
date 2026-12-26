import type { Quote, Ride } from '@lern/contracts';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { MatchingService } from '../src/matching/matching.service';
import { type Actor, bootApp, signIn } from './support/actors';
import { holdLock, lockTable } from './support/gate';
import { isolatedDatabase } from './support/isolated-database';
import { assign, offer } from './support/offers';

// M9.3, one journey at a time: nobody books a passenger ride while online as a driver, and nobody goes online as a
// driver with an active passenger ride, even when both requests race.

let app: INestApplication<App>;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);

// Own database: the race gates count lock waiters across the whole database
beforeAll(async () => {
  app = await (await bootApp({}, { DATABASE_URL: await isolatedDatabase() })).init();
});

afterAll(() => app.close());

const trip = { pickup: { lat: 11.5564, lng: 104.9282 }, dropoff: { lat: 11.5466, lng: 104.8441 }, vehicleType: 'remork' };
const quoteFor = async (a: Actor) => ((await http().post('/quotes').set(a.auth).send(trip).expect(201)).body as Quote).id;
const book = (a: Actor, quoteId: string) => http().post('/rides').set(a.auth).send({ quoteId });
const booked = async (a: Actor) => (await book(a, await quoteFor(a)).expect(201)).body as Ride;
const online = (a: Actor, on = true) => http().put('/drivers/me/availability').set(a.auth).send({ online: on });
const cancel = (a: Actor, rideId: string) => http().post(`/rides/${rideId}/cancel`).set(a.auth).send({ reason: 'changed_mind' });
const step = (a: Actor, rideId: string, action: string) => http().post(`/rides/${rideId}/${action}`).set(a.auth).expect(200);
const finishTrip = async (a: Actor, rideId: string) => {
  for (const action of ['arrive', 'start', 'complete']) await step(a, rideId, action);
};

// One person who is both a rider and a driver
const dual = async (verification = 'verified') => {
  const me = await signIn(app);
  await http().post('/drivers/me').set(me.auth).send({ vehicleType: 'remork', plate: 'PP 2A-1234' }).expect(201);
  await setVerification(me, verification);
  return signIn(app, me.phone); // a fresh token carries the driver role
};
const setVerification = (a: Actor, verification: string) =>
  db().query('UPDATE drivers SET verification = $2 WHERE user_id = $1', [a.id, verification]);
const setAvailability = (a: Actor, availability: string) =>
  db().query('UPDATE drivers SET availability = $2 WHERE user_id = $1', [a.id, availability]);
const availability = async (a: Actor) =>
  (await db().query<{ availability: string }[]>('SELECT availability FROM drivers WHERE user_id = $1', [a.id]))[0]
    .availability;
const count = async (sql: string, params: unknown[]) =>
  (await db().query<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${sql}`, params))[0].n;
const ridesOf = (a: Actor) => count('rides WHERE rider_id = $1', [a.id]);
const availabilityEvents = (a: Actor) => count('driver_availability_events WHERE driver_id = $1', [a.id]);

const notOffline = (state: string) => ({
  statusCode: 409,
  code: 'DRIVER_NOT_OFFLINE',
  message: 'Finish any offer or trip and go offline before booking a ride',
  availability: state,
});
const rideActive = (rideStatus: string) => ({
  statusCode: 409,
  code: 'PASSENGER_RIDE_ACTIVE',
  message: 'Cancel your passenger ride or wait for it to end before going online',
  rideStatus,
});
const answer = (res: { status: number; body: unknown }) => [res.status, res.body];

describe('booking while online as a driver', () => {
  it.each(['available', 'reserved', 'on_trip'])('is 409 while %s, books nothing, and the same key books once offline', async (state) => {
    const me = await dual();
    let otherRideId = '';
    if (state === 'available') await online(me).expect(200);
    else otherRideId = (await booked(await signIn(app))).id;
    const offerId = state === 'reserved' ? await offer(app, me, otherRideId) : '';
    if (state === 'on_trip') await assign(app, me, otherRideId);
    const quoteId = await quoteFor(me);
    const key = randomUUID();

    expect(answer(await book(me, quoteId).set('Idempotency-Key', key))).toEqual([409, notOffline(state)]);
    expect(await ridesOf(me)).toBe(0);
    expect(await count(`ride_events WHERE actor = 'rider' AND actor_id = $1`, [me.id])).toBe(0);
    expect(await count(`outbox_events WHERE $1 = ANY(recipients) AND payload->>'status' = 'searching'`, [me.id])).toBe(0);

    if (state === 'reserved') await http().post(`/offers/${offerId}/decline`).set(me.auth).expect(200);
    if (state === 'on_trip') await cancel(me, otherRideId).expect(200);
    await online(me, false).expect(200);
    await book(me, quoteId).set('Idempotency-Key', key).expect(201);
    expect(await ridesOf(me)).toBe(1);
  });

  it.each(['verified', 'pending', 'suspended'])('is allowed for an offline %s driver', async (verification) => {
    await booked(await dual(verification));
  });

  it('is allowed for someone who never applied to drive', async () => {
    await booked(await signIn(app));
  });
});

describe('going online with an active passenger ride', () => {
  const refused = async (me: Actor, rideStatus: string) => {
    const events = await availabilityEvents(me);
    expect(answer(await online(me))).toEqual([409, rideActive(rideStatus)]);
    expect(await availability(me)).toBe('offline');
    expect(await availabilityEvents(me)).toBe(events);
  };
  // The ride's end leaves the driver offline until they ask
  const allowed = async (me: Actor) => {
    expect(await availability(me)).toBe('offline');
    expect(answer(await online(me))).toEqual([200, { availability: 'available' }]);
  };

  it('is 409 in every active status, and allowed once the ride completes', async () => {
    const [me, other] = [await dual(), await dual()];
    const ride = await booked(me);
    await refused(me, 'searching');
    await assign(app, other, ride.id);
    await refused(me, 'driver_assigned');
    await step(other, ride.id, 'arrive');
    await refused(me, 'driver_arrived');
    await step(other, ride.id, 'start');
    await refused(me, 'in_progress');
    await step(other, ride.id, 'complete');
    await allowed(me);
  });

  it('is allowed once the ride is cancelled', async () => {
    const me = await dual();
    const ride = await booked(me);
    await refused(me, 'searching');
    // The refusal is never stored as the key's answer: the same key works once the ride is over
    const key = randomUUID();
    await online(me).set('Idempotency-Key', key).expect(409);
    await cancel(me, ride.id).expect(200);
    expect(await availability(me)).toBe('offline');
    expect(answer(await online(me).set('Idempotency-Key', key))).toEqual([200, { availability: 'available' }]);
  });

  it('is allowed once the search finds no driver', async () => {
    const me = await dual();
    const ride = await booked(me);
    await db().query(`UPDATE rides SET created_at = now() - interval '1 day' WHERE id = $1`, [ride.id]);
    await app.get(MatchingService).sync(ride.id);
    expect((await http().get(`/rides/${ride.id}`).set(me.auth).expect(200)).body).toMatchObject({ status: 'no_driver_found' });
    await allowed(me);
  });

  it("isn't blocked by another rider's ride, or by one the caller only drives", async () => {
    const me = await dual();
    const ride = await booked(await signIn(app));
    await online(me).expect(200);
    await online(me, false).expect(200);
    await assign(app, me, ride.id);
    // Drifted on purpose: offline while still the assigned driver of an active ride
    await setAvailability(me, 'offline');
    await online(me).expect(200);
  });
});

// Overlaps that exist at rollout, seeded by SQL, run to their end
describe('an overlap that already exists', () => {
  const overlapped = async () => {
    const me = await dual();
    const ride = await booked(me);
    await setAvailability(me, 'available');
    return { me, ride };
  };

  it('answers 200 to the state the driver is in, lets them go offline, then refuses online', async () => {
    const { me } = await overlapped();
    expect(answer(await online(me))).toEqual([200, { availability: 'available' }]);
    await online(me, false).expect(200);
    expect(answer(await online(me))).toEqual([409, rideActive('searching')]);
  });

  it('lets the driver work still be accepted and completed', async () => {
    const { me, ride } = await overlapped();
    await assign(app, await dual(), ride.id);
    const other = await booked(await signIn(app));
    await assign(app, me, other.id);
    await finishTrip(me, other.id);
    expect(await availability(me)).toBe('available');
  });
});

describe('other refusals come first', () => {
  it('an unverified driver gets the 403 they got before', async () => {
    const me = await dual('pending');
    await booked(me);
    const res = await online(me);
    expect(res.status).toBe(HttpStatus.FORBIDDEN);
    expect(res.body).toMatchObject({ message: 'Driver is not verified', verification: 'pending' });
  });

  it('a driver past the debt limit gets DEBT_LIMIT', async () => {
    const me = await dual();
    const ride = await booked(me);
    await db().query(
      `INSERT INTO driver_ledger_entries (driver_id, ride_id, kind, amount_minor, currency) VALUES ($1, $2, 'commission', -1000000, 'KHR')`,
      [me.id, ride.id],
    );
    const res = await online(me);
    expect(res.status).toBe(HttpStatus.FORBIDDEN);
    expect(res.body).toMatchObject({ code: 'DEBT_LIMIT' });
  });

  it('a malformed body is 400', async () => {
    const me = await dual();
    await booked(me);
    expect((await http().put('/drivers/me/availability').set(me.auth).send({ online: 'yes' })).status).toBe(400);
  });

  it('an expired quote is 410 and an unknown one 404, even while online', async () => {
    const me = await dual();
    const quoteId = await quoteFor(me);
    await db().query(`UPDATE quotes SET expires_at = now() - interval '1 second' WHERE id = $1`, [quoteId]);
    await online(me).expect(200);
    expect((await book(me, quoteId)).status).toBe(HttpStatus.GONE);
    expect((await book(me, randomUUID())).status).toBe(HttpStatus.NOT_FOUND);
  });
});

// The second racer is sent only once the first is seen waiting on a lock, and the gate opens only once both are.
// Without the lock that should hold the second, it answers early and the exact outcomes below fail.
describe('races', () => {
  it('booking first, then going online: the ride wins', async () => {
    const me = await dual();
    const quoteId = await quoteFor(me);
    // Blocks the ride INSERT but no read: booking already holds its driver lock
    await using gate = await lockTable(db(), 'rides', 'SHARE');
    const booking = book(me, quoteId).then((r) => r);
    await gate.arrived(1);
    const going = online(me).then((r) => r);
    await Promise.race([gate.arrived(2), going]);
    await gate.release();
    const [ride, refusal] = await Promise.all([booking, going]);
    expect([ride.status, answer(refusal)]).toEqual([201, [409, rideActive('searching')]]);
    expect(await ridesOf(me)).toBe(1);
    expect(await availability(me)).toBe('offline');
  });

  it('going online first, then booking: the driver wins', async () => {
    const me = await dual();
    const quoteId = await quoteFor(me);
    // Holds going online after its UPDATE and before its commit: the availability log's trigger waits on the gate
    await db().query(`
      CREATE FUNCTION race_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(93); RETURN NEW; END $$;
      CREATE TRIGGER race_gate AFTER INSERT ON driver_availability_events FOR EACH ROW EXECUTE FUNCTION race_gate()`);
    try {
      await using gate = await holdLock(db(), 'SELECT pg_advisory_xact_lock(93)');
      const going = online(me).then((r) => r);
      await gate.arrived(1);
      const booking = book(me, quoteId).then((r) => r);
      await Promise.race([gate.arrived(2), booking]);
      await gate.release();
      const [on, refusal] = await Promise.all([going, booking]);
      expect([answer(on), answer(refusal)]).toEqual([
        [200, { availability: 'available' }],
        [409, notOffline('available')],
      ]);
      expect(await ridesOf(me)).toBe(0);
    } finally {
      await db().query('DROP TRIGGER race_gate ON driver_availability_events; DROP FUNCTION race_gate()');
    }
  });

  it.each(['booking', 'accept'] as const)(
    'booking against accepting an offer on another device, %s first: the offer wins',
    async (first) => {
      const [me, bystander] = [await dual(), await signIn(app)];
      const offered = await booked(await signIn(app));
      const offerId = await offer(app, me, offered.id);
      const device = await signIn(app, me.phone);
      const [quoteId, otherQuoteId] = [await quoteFor(me), await quoteFor(bystander)];
      await using gate = await holdLock(db(), 'SELECT 1 FROM drivers WHERE user_id = $1 FOR UPDATE', [me.id]);
      const send = {
        booking: () => book(me, quoteId).then((r) => r),
        accept: () => http().post(`/offers/${offerId}/accept`).set(device.auth).then((r) => r),
      };
      const one = send[first]();
      await Promise.race([gate.arrived(1), one]);
      const two = send[first === 'booking' ? 'accept' : 'booking']();
      await Promise.race([gate.arrived(2), two]);
      await book(bystander, otherQuoteId).expect(201);
      await gate.release();
      const [a, b] = await Promise.all([one, two]);
      const [booking, accept] = first === 'booking' ? [a, b] : [b, a];
      expect(accept.status).toBe(200);
      expect(booking.status).toBe(409);
      expect(booking.body).toMatchObject({ code: 'DRIVER_NOT_OFFLINE' });
      expect(await ridesOf(me)).toBe(0);
      expect(await count(`ride_offers WHERE driver_id = $1 AND status = 'pending'`, [me.id])).toBe(0);
      expect(await availability(me)).toBe('on_trip');
    },
  );
});

// Matching inherits the rule without code of its own: matching.int-spec.ts ("passes over a nearer driver who is
// offline") shows it never offers to an offline driver, which every passenger is.
