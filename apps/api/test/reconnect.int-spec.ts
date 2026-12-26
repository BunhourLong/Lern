import { type ActiveRides, DRIVER_CONNECTIVITY_EVENT, type Quote, RIDE_UPDATED_EVENT, type Ride } from '@lern/contracts';
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { LocationService } from '../src/location/location.service';
import { MatchingRepository } from '../src/matching/matching.repository';
import { MatchingService } from '../src/matching/matching.service';
import { OutboxService } from '../src/outbox/outbox.service';
import { type Actor, bootApp, signIn } from './support/actors';
import { isolatedDatabase } from './support/isolated-database';
import { assign, offer } from './support/offers';

// PLAN.md M5 box 2: a client that was away reconnects (the server joins its user room at handshake), fetches the
// REST snapshot, then applies only events with seq > the snapshot's version. Events sent while it was away are
// not kept for it; one in flight as it reconnects can still arrive, and the seq rule drops it. The test proves the
// snapshot holds what was missed and that the events newer than it are exactly what came after.
// A driver who goes silent or disconnects mid-trip keeps the trip: nothing cancels or moves it.

let app: INestApplication<App>;
let url: string;
const http = () => request(app.getHttpServer());
const db = () => app.get(DataSource);

// Own database: sweep, reconcile and presence scan every row
beforeAll(async () => {
  app = await bootApp({}, { DATABASE_URL: await isolatedDatabase() });
  await app.listen(0, '127.0.0.1');
  url = await app.getUrl();
});
const sockets: Socket[] = [];
afterEach(() => {
  jest.restoreAllMocks();
  sockets.splice(0).forEach((s) => s.disconnect());
});
afterAll(() => app.close());

const pickup = { lat: 11.5564, lng: 104.9282 };
const verifiedDriver = async () => {
  const me = await signIn(app);
  await http().post('/drivers/me').set(me.auth).send({ vehicleType: 'remork', plate: 'PP 2A-1234' }).expect(201);
  await db().query(`UPDATE drivers SET verification = 'verified' WHERE user_id = $1`, [me.id]);
  return signIn(app, me.phone);
};
const book = async (rider: Actor) => {
  const trip = { pickup, dropoff: { lat: pickup.lat - 0.01, lng: pickup.lng }, vehicleType: 'remork' };
  const quote = (await http().post('/quotes').set(rider.auth).send(trip).expect(201)).body as Quote;
  return (await http().post('/rides').set(rider.auth).send({ quoteId: quote.id }).expect(201)).body as Ride;
};
const step = (d: Actor, rideId: string, action: string) => http().post(`/rides/${rideId}/${action}`).set(d.auth).expect(200);
const snapshot = async (a: Actor) => (await http().get('/me/active-ride').set(a.auth).expect(200)).body as ActiveRides;
const listen = async (a: Actor) => {
  const socket = io(url, { auth: { token: a.tokens.accessToken }, transports: ['websocket'], reconnection: false });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('connect_error', reject));
  const rides: Ride[] = [];
  socket.on(RIDE_UPDATED_EVENT, (r: Ride) => rides.push(r));
  const until = async (done: (seen: Ride[]) => boolean) => {
    for (const end = Date.now() + 1000; !done(rides); ) {
      if (Date.now() > end) throw new Error(`ride events so far: ${rides.map((r) => r.version).join(', ')}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return { socket, rides, until };
};

it('gives a rider back what they missed through the snapshot, then only events with a higher seq', async () => {
  const [rider, driver] = [await signIn(app), await verifiedDriver()];
  const ride = await assign(app, driver, (await book(rider)).id);
  const before = await listen(rider);
  before.socket.disconnect();

  await step(driver, ride.id, 'arrive'); // v3, missed
  await step(driver, ride.id, 'start'); // v4, missed
  const after = await listen(rider);
  const { rider: held } = await snapshot(rider);
  expect(held).toMatchObject({ id: ride.id, status: 'in_progress', version: 4 });
  await step(driver, ride.id, 'complete');

  // The new socket may still get a missed event the outbox was sending as it connected (at-least-once, any order),
  // so the client rule is the snapshot plus whatever is newer than it: here exactly the completion
  await after.until((rides) => rides.some((r) => r.version === 5));
  expect(after.rides.filter((r) => r.version > held!.version).map((r) => [r.status, r.version])).toEqual([['completed', 5]]);
});

it('gives a reconnecting driver their pending offer in the snapshot, and nobody else', async () => {
  const [mine, other] = [await verifiedDriver(), await verifiedDriver()];
  const ride = await book(await signIn(app));
  const offerId = await offer(app, mine, ride.id);

  const { offer: held } = await snapshot(mine);
  expect(held).toMatchObject({ id: offerId, rideId: ride.id, status: 'pending', pickup: ride.pickup, fare: ride.fare });
  expect((await snapshot(other)).offer).toBeNull();
  await http().post(`/offers/${held!.id}/accept`).set(mine.auth).expect(200);
  expect(await snapshot(mine)).toMatchObject({ driver: { id: ride.id, status: 'driver_assigned' }, offer: null });
});

it('leaves out an offer that is already past its expiry by the database clock', async () => {
  const driver = await verifiedDriver();
  const offerId = await offer(app, driver, (await book(await signIn(app))).id);
  await db().query(`UPDATE ride_offers SET expires_at = now() - interval '1 millisecond' WHERE id = $1`, [offerId]);
  expect((await snapshot(driver)).offer).toBeNull();
});

it('keeps the trip, its accepted offer and the driver on_trip through 10 min of driver silence and disconnect', async () => {
  const [rider, driver] = [await signIn(app), await verifiedDriver()];
  await http().post('/drivers/me/locations').set(driver.auth).send({ points: [{ ...pickup, recordedAt: new Date().toISOString() }] }).expect(200);
  const ride = await assign(app, driver, (await book(rider)).id);
  await step(driver, ride.id, 'arrive');
  const trip = (await step(driver, ride.id, 'start')).body as Ride;
  (await listen(driver)).socket.disconnect();
  await db().query(`UPDATE driver_locations SET received_at = now() - interval '10 minutes' WHERE driver_id = $1`, [driver.id]);

  await app.get(LocationService).presence(30, 300);
  await app.get(MatchingService).sweep();
  await app.get(MatchingService).reconcile();

  expect((await snapshot(rider)).rider).toEqual(trip);
  const [{ availability }] = await db().query<{ availability: string }[]>('SELECT availability FROM drivers WHERE user_id = $1', [
    driver.id,
  ]);
  expect(availability).toBe('on_trip');
  const offers = await db().query<{ status: string }[]>('SELECT status FROM ride_offers WHERE ride_id = $1', [ride.id]);
  expect(offers).toEqual([{ status: 'accepted' }]);
});

// PLAN.md M9.5: the phone names what it still holds, and one read says how it ended and whether its driver is silent
const read = (a: Actor, held: Record<string, string> = {}) => http().get('/me/active-ride').query(held).set(a.auth).expect(200);
const readHeld = async (a: Actor, held: Record<string, string>) => (await read(a, held)).body as ActiveRides;
const cancel = (a: Actor, rideId: string, reason = 'changed_mind') =>
  http().post(`/rides/${rideId}/cancel`).set(a.auth).send({ reason }).expect(200);
const report = (d: Actor, recordedAt = new Date()) =>
  http()
    .post('/drivers/me/locations')
    .set(d.auth)
    .send({ points: [{ ...pickup, recordedAt: recordedAt.toISOString() }] })
    .expect(200);
// What an ended job shows of the places booked above (3 decimals)
const coarse = { pickup: { lat: 11.556, lng: 104.928 }, dropoff: { lat: 11.546, lng: 104.928 } };
// Runs `act` in the middle of the next read: after the rides were read, before the offer is
const duringRead = (act: () => PromiseLike<unknown>) => {
  const offers = app.get(MatchingRepository);
  const real = offers.pendingFor.bind(offers);
  jest.spyOn(offers, 'pendingFor').mockImplementationOnce(async (...args) => {
    await act();
    return real(...args);
  });
};

describe('one coherent read', () => {
  it('keeps the job through an accept that commits between the ride reads and the offer read', async () => {
    const driver = await verifiedDriver();
    const ride = await book(await signIn(app));
    const offerId = await offer(app, driver, ride.id);
    const named = { driverRideId: ride.id, offerId };

    duringRead(() => http().post(`/offers/${offerId}/accept`).set(driver.auth).expect(200));
    expect(await readHeld(driver, named)).toMatchObject({
      driver: null,
      offer: { id: offerId, status: 'pending' },
      held: { driver: null, offer: { id: offerId, status: 'pending' } },
    });

    expect(await readHeld(driver, named)).toMatchObject({
      driver: { id: ride.id, status: 'driver_assigned' },
      offer: null,
      held: { driver: { id: ride.id }, offer: { id: offerId, status: 'accepted' } },
    });
  });

  it('never mixes in a booking that commits during the read', async () => {
    const rider = await signIn(app);
    const old = await book(rider);
    await cancel(rider, old.id);
    let next: Ride | undefined;

    duringRead(async () => (next = await book(rider)));
    expect(await readHeld(rider, { riderRideId: old.id })).toMatchObject({
      rider: null,
      held: { rider: { id: old.id, status: 'cancelled', version: 2 } },
    });

    expect(await readHeld(rider, { riderRideId: old.id })).toMatchObject({
      rider: { id: next!.id, status: 'searching' },
      held: { rider: { id: old.id, status: 'cancelled' } },
    });
  });

  it('shows an end that commits during the read either everywhere or nowhere', async () => {
    const rider = await signIn(app);
    const ride = await book(rider);

    duringRead(() => cancel(rider, ride.id));
    expect(await readHeld(rider, { riderRideId: ride.id })).toMatchObject({ rider: ride, held: { rider: ride } });

    expect(await readHeld(rider, { riderRideId: ride.id })).toMatchObject({
      rider: null,
      held: { rider: { id: ride.id, status: 'cancelled', version: 2 } },
    });
  });
});

describe('how the held ride ended', () => {
  // Reads twice: the end is state, not an event that is used up
  const expectEnded = async (rider: Actor, ride: Ride, status: Ride['status'], version: number) => {
    const first = await read(rider, { riderRideId: ride.id });
    expect(first.body).toMatchObject({
      rider: null,
      held: { rider: { ...ride, status, version }, driver: null, offer: null },
      connectivity: null,
    });
    expect((await read(rider, { riderRideId: ride.id })).text).toBe(first.text);
  };

  it('tells a rider who was away through the trip that it completed, with its exact places', async () => {
    const [rider, driver] = [await signIn(app), await verifiedDriver()];
    await report(driver);
    const ride = await book(rider);
    await assign(app, driver, ride.id);
    for (const action of ['arrive', 'start', 'complete']) await step(driver, ride.id, action);
    await expectEnded(rider, ride, 'completed', 5);
    expect((await readHeld(driver, { driverRideId: ride.id })).held!.driver).toMatchObject({ status: 'completed', ...coarse });
  });

  it('tells a rider that their driver cancelled', async () => {
    const [rider, driver] = [await signIn(app), await verifiedDriver()];
    const ride = await book(rider);
    await assign(app, driver, ride.id);
    await cancel(driver, ride.id, 'vehicle_problem');
    await expectEnded(rider, ride, 'cancelled', 3);
  });

  it('tells a rider that no driver was found', async () => {
    const rider = await signIn(app);
    const ride = await book(rider);
    await db().query(`UPDATE rides SET created_at = now() - interval '1 hour' WHERE id = $1`, [ride.id]);
    await app.get(MatchingService).sync(ride.id);
    await expectEnded(rider, ride, 'no_driver_found', 2);
  });

  it('tells a driver that the rider cancelled, with rounded places, next to the newer offer', async () => {
    const [rider, driver] = [await signIn(app), await verifiedDriver()];
    const ride = await book(rider);
    await assign(app, driver, ride.id);
    expect((await readHeld(driver, { driverRideId: ride.id })).held!.driver).toMatchObject({
      status: 'driver_assigned',
      pickup: ride.pickup,
      dropoff: ride.dropoff,
    });

    await cancel(rider, ride.id);
    const next = await book(await signIn(app));
    const offerId = await offer(app, driver, next.id);

    expect(await readHeld(driver, { driverRideId: ride.id })).toMatchObject({
      driver: null,
      offer: { id: offerId, status: 'pending', pickup: next.pickup, dropoff: next.dropoff },
      held: { rider: null, driver: { id: ride.id, status: 'cancelled', version: 3, ...coarse }, offer: null },
    });
  });

  it('tells a driver how an offer they missed ended, with rounded places', async () => {
    const driver = await verifiedDriver();
    const matching = app.get(MatchingService);
    const offered = async () => {
      const rider = await signIn(app);
      const ride = await book(rider);
      return { rider, ride, offerId: await offer(app, driver, ride.id) };
    };
    const missed = async (offerId: string, status: string) => {
      const body = await readHeld(driver, { offerId });
      expect(body.offer).toBeNull();
      expect(body.held!.offer).toMatchObject({ id: offerId, status, ...coarse });
    };
    const pastExpiry = (offerId: string) =>
      db().query(`UPDATE ride_offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offerId]);

    const expired = await offered();
    const exact = { pickup: expired.ride.pickup, dropoff: expired.ride.dropoff };
    expect((await readHeld(driver, { offerId: expired.offerId })).held!.offer).toMatchObject({ status: 'pending', ...exact });
    await pastExpiry(expired.offerId);
    const unswept = await readHeld(driver, { offerId: expired.offerId });
    expect(unswept).toMatchObject({ offer: null, held: { offer: { status: 'pending', ...coarse } } });
    await matching.expire(expired.offerId);
    await missed(expired.offerId, 'expired');

    const withdrawn = await offered();
    await cancel(withdrawn.rider, withdrawn.ride.id);
    await matching.sync(withdrawn.ride.id);
    await missed(withdrawn.offerId, 'cancelled');

    const declined = await offered();
    await http().post(`/offers/${declined.offerId}/decline`).set(driver.auth).expect(200);
    await missed(declined.offerId, 'declined');
  });
});

describe('no id oracle', () => {
  it('answers an unknown id, anyone else’s and a wrong side with the same bytes', async () => {
    const [rider, driver, other] = [await signIn(app), await verifiedDriver(), await verifiedDriver()];
    const theirs = await book(rider);
    await assign(app, driver, theirs.id);
    const theirOffer = await offer(app, other, (await book(await signIn(app))).id);
    // The caller has one ended ride on each side, and booked a ride that is offered to someone else
    const caller = await verifiedDriver();
    const passenger = await signIn(app);
    const drove = await book(passenger);
    await assign(app, caller, drove.id);
    await cancel(passenger, drove.id);
    await http().put('/drivers/me/availability').set(caller.auth).send({ online: false }).expect(200); // to book
    const rode = await book(caller);
    const offerOfMyRide = await offer(app, await verifiedDriver(), rode.id);
    await cancel(caller, rode.id);
    expect((await readHeld(caller, { riderRideId: rode.id, driverRideId: drove.id })).held).toMatchObject({
      rider: { id: rode.id },
      driver: { id: drove.id },
    });

    const nothing = (await read(caller)).text;
    expect(JSON.parse(nothing)).toEqual({
      rider: null,
      driver: null,
      offer: null,
      held: { rider: null, driver: null, offer: null },
      connectivity: null,
    });
    const misses: Record<string, string>[] = [
      { riderRideId: theirs.id },
      { driverRideId: theirs.id },
      { offerId: theirOffer },
      { offerId: offerOfMyRide },
      { riderRideId: randomUUID(), driverRideId: randomUUID(), offerId: randomUUID() },
      { riderRideId: drove.id },
      { driverRideId: rode.id },
    ];
    for (const miss of misses) expect({ miss, body: (await read(caller, miss)).text }).toEqual({ miss, body: nothing });
  });

  it('rejects a malformed, empty or repeated id, and a caller without a token', async () => {
    const me = await signIn(app);
    const id = randomUUID();
    for (const name of ['riderRideId', 'driverRideId', 'offerId']) {
      for (const query of [`${name}=nope`, `${name}=`, `${name}=${id}&${name}=${id}`]) {
        await http().get(`/me/active-ride?${query}`).set(me.auth).expect(400);
      }
    }
    await http().get(`/me/active-ride?riderRideId=${id}`).expect(401);
  });
});

describe('whether the driver has gone silent', () => {
  const silent = (d: Actor, seconds: number) =>
    db().query('UPDATE driver_locations SET received_at = now() - make_interval(secs => $2) WHERE driver_id = $1', [d.id, seconds]);
  const seen = async (d: Actor) => {
    const [row] = await db().query<{ at: Date; staleRideId: string | null }[]>(
      'SELECT received_at AS at, stale_ride_id AS "staleRideId" FROM driver_locations WHERE driver_id = $1',
      [d.id],
    );
    return { lastSeenAt: row.at.toISOString(), staleRideId: row.staleRideId };
  };
  const onTrip = async () => {
    const [rider, driver] = [await signIn(app), await verifiedDriver()];
    await report(driver);
    const ride = await assign(app, driver, (await book(rider)).id);
    return { rider, driver, ride };
  };
  const connectivity = async (a: Actor) => (await snapshot(a)).connectivity;
  const sweep = () => app.get(LocationService).presence(30, 300);
  // What driver:connectivity told `a` since the last call; a sentinel queued now marks where that ends
  const announced = async (a: Actor) => {
    const { socket } = await listen(a);
    const events: unknown[] = [];
    socket.on(DRIVER_CONNECTIVITY_EVENT, (e) => events.push(e));
    return async () => {
      await db().query(`INSERT INTO outbox_events (topic, recipients, payload) VALUES ($1, ARRAY[$2]::uuid[], '{"sentinel":true}')`, [
        DRIVER_CONNECTIVITY_EVENT,
        a.id,
      ]);
      app.get(OutboxService).kick(); // a raw insert kicks nothing
      for (const end = Date.now() + 2000; !events.some((e) => (e as { sentinel?: boolean }).sentinel); ) {
        if (Date.now() > end) throw new Error('no sentinel within 2 s');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return events.splice(0).slice(0, -1);
    };
  };

  it('does not call a silence stale before the sweep has announced it, as nothing would take that back', async () => {
    const { rider, driver, ride } = await onTrip();
    const told = await announced(rider);
    await silent(driver, 32);
    expect(await connectivity(rider)).toEqual({ rideId: ride.id, stale: false, lastSeenAt: (await seen(driver)).lastSeenAt });

    await report(driver); // points resume before the sweep
    await sweep();
    expect(await told()).toEqual([]);
    expect(await connectivity(rider)).toEqual({ rideId: ride.id, stale: false, lastSeenAt: (await seen(driver)).lastSeenAt });
  });

  it('says stale once announced, and fresh as soon as points resume while the flag is still set', async () => {
    const { rider, driver, ride } = await onTrip();
    const told = await announced(rider);
    await silent(driver, 31);
    await sweep();
    const stale = { rideId: ride.id, stale: true, lastSeenAt: (await seen(driver)).lastSeenAt };
    expect(await told()).toEqual([stale]);
    expect(await connectivity(rider)).toEqual(stale);
    expect(await connectivity(driver)).toBeNull();

    await report(driver, new Date(Date.now() - 60_000)); // older than the stored point: not a sign of life
    expect(await connectivity(rider)).toEqual(stale);
    await silent(driver, 20); // the age rule, with the flag set
    expect(await connectivity(rider)).toMatchObject({ stale: false });
    await silent(driver, 31);

    const before = { ...stale, lastSeenAt: (await seen(driver)).lastSeenAt };
    duringRead(() => report(driver)); // points resume during the read: the snapshot is from before them
    expect(await connectivity(rider)).toEqual(before);

    const { lastSeenAt, staleRideId } = await seen(driver);
    expect(staleRideId).toBe(ride.id);
    const fresh = { rideId: ride.id, stale: false, lastSeenAt };
    expect(await connectivity(rider)).toEqual(fresh);
    await sweep();
    expect(await told()).toEqual([fresh]);
  });

  it('does not take the flag of an earlier ride for this one', async () => {
    const first = await onTrip();
    await silent(first.driver, 31);
    await sweep();
    await cancel(first.rider, first.ride.id);
    const rider = await signIn(app);
    const next = await assign(app, first.driver, (await book(rider)).id);
    const { lastSeenAt, staleRideId } = await seen(first.driver);
    expect(staleRideId).toBe(first.ride.id);
    expect(await connectivity(rider)).toEqual({ rideId: next.id, stale: false, lastSeenAt });

    await sweep();
    expect(await connectivity(rider)).toEqual({ rideId: next.id, stale: true, lastSeenAt });
  });

  it('says nothing without a driver, without a point, or once the ride has ended', async () => {
    const searching = await signIn(app);
    await book(searching);
    expect(await connectivity(searching)).toBeNull();

    const [rider, driver] = [await signIn(app), await verifiedDriver()];
    await assign(app, driver, (await book(rider)).id);
    expect(await connectivity(rider)).toBeNull();

    const ended = await onTrip();
    await cancel(ended.rider, ended.ride.id);
    expect((await readHeld(ended.rider, { riderRideId: ended.ride.id })).connectivity).toBeNull();
  });
});
