import type { Offer, Ride } from '@lern/contracts';
import { createActiveRideStore } from './active-ride.store';

const ride = (
  id: string,
  version: number,
  status: Ride['status'] = 'driver_assigned',
) => ({ id, version, status } as Ride);
const offer = (
  id: string,
  rideId: string,
  status: Offer['status'] = 'pending',
) => ({ id, rideId, status } as Offer);
const at = (s: number) =>
  new Date(Date.UTC(2026, 10, 1, 10, 0, s)).toISOString();

it('keeps the rider’s ride at its highest version, whatever order the events come in', () => {
  const store = createActiveRideStore();
  const { applyRide } = store.getState();
  applyRide(ride('a', 1, 'searching'), 'rider');
  applyRide(ride('a', 3, 'driver_arrived'));
  applyRide(ride('a', 2));
  applyRide(ride('a', 3, 'driver_arrived'));
  expect(store.getState().rider).toEqual(ride('a', 3, 'driver_arrived'));
});

it('puts an event for the ride of the held offer on the driver side, any other unknown ride on the rider side', () => {
  const store = createActiveRideStore();
  store.getState().applyOffer(offer('o', 'b'));
  store.getState().applyRide(ride('b', 2));
  store.getState().applyRide(ride('c', 1, 'searching'));
  expect([store.getState().driver?.id, store.getState().rider?.id]).toEqual([
    'b',
    'c',
  ]);
});

it('takes the snapshot on reconnect, unless it holds a newer version of the same ride already', () => {
  const store = createActiveRideStore();
  store.getState().applyRide(ride('a', 2), 'rider');
  store.getState().applySnapshot({
    rider: ride('a', 4, 'in_progress'),
    driver: null,
    offer: offer('o', 'b'),
  });
  expect(store.getState()).toMatchObject({
    rider: ride('a', 4, 'in_progress'),
    offer: offer('o', 'b'),
  });

  store.getState().applyRide(ride('a', 5, 'completed'));
  store.getState().applySnapshot({
    rider: ride('a', 4, 'in_progress'),
    driver: null,
    offer: null,
  });
  expect(store.getState()).toMatchObject({
    rider: ride('a', 5, 'completed'),
    offer: null,
  });
});

it('drops what the snapshot no longer has: the ride ended while the app was away', () => {
  const store = createActiveRideStore();
  store.getState().applyRide(ride('a', 4, 'in_progress'), 'rider');
  store.getState().applySnapshot({ rider: null, driver: null });
  expect(store.getState().rider).toBeNull();
});

it.each(['completed', 'cancelled', 'no_driver_found'] as const)(
  'keeps a %s rider ride through reconnect until dismissed',
  status => {
    const store = createActiveRideStore();
    const s = store.getState;
    const ended = ride('a', 4, status);
    s().applyRide(ended, 'rider');
    s().applySnapshot({ rider: null, driver: null });
    expect(s().rider).toEqual(ended);

    s().dismissRiderRide('a');
    expect(s().dismissedRiderIds).toEqual(new Set(['a']));
    s().applySnapshot({ rider: null, driver: null });
    expect(s().rider).toBeNull();
  },
);

it('only dismisses the current ended rider ride', () => {
  const store = createActiveRideStore();
  const s = store.getState;
  expect(s().dismissRiderRide).toEqual(expect.any(Function));
  s().applyRide(ride('a', 2), 'rider');
  s().dismissRiderRide('a');
  s().applyRide(ride('a', 3, 'completed'), 'rider');
  s().dismissRiderRide('other');
  expect(s().dismissedRiderIds).toEqual(new Set());
});

it('keeps offers by their status rules and lets the snapshot replace an offer it no longer holds', () => {
  const store = createActiveRideStore();
  store.getState().applyOffer(offer('o', 'b'));
  store.getState().applyOffer(offer('o', 'b', 'expired'));
  store.getState().applyOffer(offer('o', 'b'));
  expect(store.getState().offer?.status).toBe('expired');
  store
    .getState()
    .applySnapshot({ rider: null, driver: null, offer: offer('p', 'c') });
  expect(store.getState().offer).toEqual(offer('p', 'c'));
});

it('keeps the newest driver position and connectivity for the rider’s current ride only', () => {
  const store = createActiveRideStore();
  const s = () => store.getState();
  s().applyRide(ride('a', 2), 'rider');
  s().applyPosition({ rideId: 'a', lat: 11.5, lng: 104.9, recordedAt: at(2) });
  s().applyPosition({ rideId: 'a', lat: 11.6, lng: 104.9, recordedAt: at(1) });
  s().applyPosition({ rideId: 'other', lat: 12, lng: 105, recordedAt: at(9) });
  s().applyConnectivity({ rideId: 'a', stale: false, lastSeenAt: at(5) });
  s().applyConnectivity({ rideId: 'a', stale: true, lastSeenAt: at(4) });
  expect([s().position?.lat, s().connectivity?.stale]).toEqual([11.5, false]);

  s().applyRide(ride('a', 6, 'completed'));
  s().applyRide(ride('n', 1, 'searching'), 'rider');
  expect([s().position, s().connectivity]).toEqual([null, null]); // a new ride starts with no driver on the map
});

it('clears stale connectivity only when a newer position for the current ride arrives', () => {
  const store = createActiveRideStore();
  const s = store.getState;
  const current = ride('a', 2);
  const position = { rideId: 'a', lat: 11.5, lng: 104.9, recordedAt: at(2) };
  const stale = { rideId: 'a', stale: true, lastSeenAt: at(10) };
  s().applyRide(current, 'rider');
  s().applyPosition(position);
  s().applyConnectivity(stale);
  s().applySnapshot({ rider: current, driver: null });
  expect(s().connectivity).toEqual(stale);

  for (const ignored of [
    { ...position, lat: 11.6 },
    { ...position, recordedAt: at(1) },
    { ...position, rideId: 'other', recordedAt: at(12) },
  ]) {
    s().applyPosition(ignored);
    expect(s().position).toEqual(position);
    expect(s().connectivity).toEqual(stale);
  }

  const newer = { ...position, recordedAt: at(3) };
  s().applyPosition(newer);
  expect(s().position).toEqual(newer);
  expect(s().connectivity).toEqual({ ...stale, stale: false });

  const staleAgain = { ...stale, lastSeenAt: at(11) };
  s().applyConnectivity(staleAgain);
  expect(s().connectivity).toEqual(staleAgain);
});

it('forgets everything on reset (sign-out)', () => {
  const store = createActiveRideStore();
  store.getState().applyRide(ride('a', 2, 'completed'), 'rider');
  expect(store.getState().dismissRiderRide).toEqual(expect.any(Function));
  store.getState().dismissRiderRide('a');
  store.getState().applyOffer(offer('o', 'b'));
  store.getState().reset();
  expect(store.getState()).toMatchObject({
    rider: null,
    driver: null,
    offer: null,
    position: null,
    connectivity: null,
    dismissedRiderIds: new Set(),
  });
});

it('takes a command response for another ride even when the held one never got its final event', () => {
  const store = createActiveRideStore();
  store.getState().applyRide(ride('a', 4, 'in_progress'), 'rider'); // its completion was lost
  store.getState().applyRide(ride('b', 1, 'searching'), 'rider'); // the new booking's response
  expect(store.getState().rider).toEqual(ride('b', 1, 'searching'));
  store.getState().applyRide(ride('a', 5, 'completed')); // the late event of the old ride
  expect(store.getState().rider).toEqual(ride('b', 1, 'searching'));
});

// A server that names `held`
type Snapshot = Parameters<
  ReturnType<ReturnType<typeof createActiveRideStore>['getState']>['applySnapshot']
>[0];
const read = ({
  held,
  ...now
}: Partial<Omit<Snapshot, 'held'>> & {
  held?: Partial<NonNullable<Snapshot['held']>>;
} = {}): Snapshot => ({
  rider: null,
  driver: null,
  offer: null,
  ...now,
  held: { rider: null, driver: null, offer: null, ...held },
});

describe('a read that names what the phone holds', () => {
  it.each(['rider', 'driver'] as const)(
    'takes the higher version of the %s ride, the read’s on a tie, and clears a null one',
    side => {
      const store = createActiveRideStore();
      const s = store.getState;
      s().applyRide(ride('a', 5, 'completed'), side);
      s().applySnapshot(read({ held: { [side]: ride('a', 4, 'in_progress') } }));
      expect(s()[side]).toEqual(ride('a', 5, 'completed'));

      // the server rounds the places of an ended driver ride
      const rounded = {
        ...ride('a', 5, 'completed'),
        pickup: { lat: 11.55, lng: 104.92 },
      };
      s().applySnapshot(read({ held: { [side]: rounded } }));
      expect(s()[side]).toEqual(rounded);

      s().applySnapshot(read()); // not the caller’s ride on this side
      expect(s()[side]).toBeNull();
    },
  );

  it('prefers the active ride to the held one it replaced', () => {
    const store = createActiveRideStore();
    const s = store.getState;
    s().applyRide(ride('a', 4, 'in_progress'), 'rider');
    s().applySnapshot(
      read({
        rider: ride('b', 1, 'searching'),
        held: { rider: ride('a', 5, 'completed') },
      }),
    );
    expect(s().rider).toEqual(ride('b', 1, 'searching'));
  });

  it.each(['declined', 'expired', 'cancelled'] as const)(
    'shows how the held offer ended: %s',
    status => {
      const store = createActiveRideStore();
      const s = store.getState;
      s().applyOffer(offer('o', 'b'));
      s().applySnapshot(read({ held: { offer: offer('o', 'b', status) } }));
      expect(s().offer).toEqual(offer('o', 'b', status));
    },
  );

  it('drops a held offer that was accepted: the ride carries it', () => {
    const store = createActiveRideStore();
    const s = store.getState;
    s().applyOffer(offer('o', 'b'));
    s().applySnapshot(read({ held: { offer: offer('o', 'b', 'accepted') } }));
    expect(s().offer).toBeNull();
  });

  it('stores a held offer that is still pending but no longer live as expired', () => {
    const store = createActiveRideStore();
    const s = store.getState;
    s().applyOffer(offer('o', 'b'));
    s().applySnapshot(read({ held: { offer: offer('o', 'b') } }));
    expect(s().offer).toEqual(offer('o', 'b', 'expired'));

    s().applySnapshot(read());
    expect(s().offer).toBeNull();
  });

  it('never turns an offer known as final back into pending', () => {
    const store = createActiveRideStore();
    const s = store.getState;
    s().applyOffer(offer('o', 'b', 'declined'));
    s().applySnapshot(
      read({ offer: offer('o', 'b'), held: { offer: offer('o', 'b') } }),
    );
    expect(s().offer).toEqual(offer('o', 'b', 'declined'));
  });

  it('keeps the status of an offer known as final, with the rest as the read has it', () => {
    const store = createActiveRideStore();
    const s = store.getState;
    const at4 = { lat: 11.5564, lng: 104.9282 };
    const rounded = { lat: 11.556, lng: 104.928 }; // the server rounds an ended offer
    s().applyOffer({ ...offer('o', 'b', 'declined'), pickup: at4 });
    s().applySnapshot(
      read({
        held: { offer: { ...offer('o', 'b', 'expired'), pickup: rounded } },
      }),
    );
    expect(s().offer).toEqual({
      ...offer('o', 'b', 'declined'),
      pickup: rounded,
    });
  });

  it.each(['rider', 'driver'] as const)(
    'never brings a dismissed %s ride back through a late event or answer',
    side => {
      const store = createActiveRideStore();
      const s = store.getState;
      s().applyRide(ride('a', 5, 'completed'), side);
      if (side === 'rider') s().dismissRiderRide('a');
      else s().dismissDriverItem('a');
      s().applySnapshot(read());

      s().applyRide(ride('a', 4, 'in_progress'));

      expect([s().rider, s().driver]).toEqual([null, null]);

      s().applyRide(ride('a', 4, 'in_progress'), side); // a replayed answer
      expect([s().rider, s().driver]).toEqual([null, null]);
    },
  );

  it('keeps a dismissed ride gone', () => {
    const store = createActiveRideStore();
    const s = store.getState;
    s().applyRide(ride('a', 4, 'completed'), 'rider');
    s().applyRide(ride('d', 4, 'cancelled'), 'driver');
    s().dismissRiderRide('a');
    s().dismissDriverItem('d');
    s().applySnapshot(read());
    expect([s().rider, s().driver]).toEqual([null, null]);
    expect(s().dismissedDriverIds).toEqual(new Set(['d']));

    s().reset();
    expect(s().dismissedDriverIds).toEqual(new Set());
  });

  it('applies connectivity only for the rider ride it leaves on screen, newest first', () => {
    const store = createActiveRideStore();
    const s = store.getState;
    const rider = ride('a', 2);
    const seen = (stale: boolean, second: number, rideId = 'a') => ({
      rideId,
      stale,
      lastSeenAt: at(second),
    });
    const apply = (connectivity?: ReturnType<typeof seen> | null) =>
      s().applySnapshot(read({ rider, connectivity }));

    apply(seen(false, 5, 'other'));
    expect(s().connectivity).toBeNull();
    apply(seen(false, 5));
    expect(s().connectivity).toEqual(seen(false, 5));
    apply(seen(true, 5)); // equal instant: silent wins
    expect(s().connectivity).toEqual(seen(true, 5));
    apply(seen(false, 5));
    apply(seen(false, 4));
    apply(null);
    apply();
    expect(s().connectivity).toEqual(seen(true, 5));
    s().applyConnectivity(seen(false, 6));
    expect(s().connectivity).toEqual(seen(false, 6));

    s().applySnapshot(
      read({
        held: { rider: ride('a', 3, 'completed') },
        connectivity: seen(true, 9),
      }),
    );
    expect(s().connectivity).toBeNull();
  });
});

it('holds no driver position or connectivity for an ended rider ride', () => {
  const store = createActiveRideStore();
  const s = store.getState;
  const position = { rideId: 'a', lat: 11.5, lng: 104.9, recordedAt: at(2) };
  const silent = { rideId: 'a', stale: true, lastSeenAt: at(2) };
  s().applyRide(ride('a', 2), 'rider');
  s().applyPosition(position);
  s().applyConnectivity(silent);

  s().applyRide(ride('a', 3, 'completed'));
  expect([s().position, s().connectivity]).toEqual([null, null]);

  s().applyPosition({ ...position, recordedAt: at(3) });
  s().applyConnectivity({ ...silent, lastSeenAt: at(3) });
  expect([s().position, s().connectivity]).toEqual([null, null]);
});
