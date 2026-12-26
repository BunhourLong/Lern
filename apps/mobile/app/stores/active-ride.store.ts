import type {
  ActiveRides,
  DriverConnectivity,
  DriverPosition,
  Offer,
  Ride,
} from '@lern/contracts';
import { createStore } from 'zustand/vanilla';
import {
  isEndedRide,
  keepConnectivity,
  keepNewer,
  keepOffer,
  keepRide,
} from '../utils/ordering';

export type Side = 'rider' | 'driver';

export type ActiveRideState = {
  rider: Ride | null; // the ride this user is riding
  driver: Ride | null; // the ride this user is driving
  offer: Offer | null; // the offer this user holds as a driver
  position: DriverPosition | null; // the rider's driver on the map
  connectivity: DriverConnectivity | null; // whether that driver went silent
  dismissedRiderIds: ReadonlySet<string>;
  dismissRiderRide(id: string): void;
  dismissedDriverIds: ReadonlySet<string>; // driver cards closed: rides and offers
  dismissDriverItem(id: string): void;
  // command responses know their side (book → rider, accept → driver); events are placed by ride id
  applyRide(ride: Ride, side?: Side): void;
  applyOffer(offer: Offer): void;
  applyPosition(position: DriverPosition): void;
  applyConnectivity(connectivity: DriverConnectivity): void;
  // REST snapshot after (re)connecting: what the server holds now, unless an event already brought something newer.
  // With `held`, the read must have named what this store holds: anything it answers null for is dropped
  applySnapshot(snapshot: ActiveRides): void;
  reset(): void; // sign-out: the next user must not see this one's rides
};

// Invariant 8 on the client: every ride kept at its highest version, events applied through utils/ordering
export const createActiveRideStore = () =>
  createStore<ActiveRideState>()((set, get) => {
    const sideOf = (ride: Ride): Side => {
      const { rider, driver, offer } = get();
      if (
        ride.id === driver?.id ||
        (ride.id !== rider?.id && ride.id === offer?.rideId)
      )
        return 'driver';
      return 'rider';
    };
    // A different rider ride (a new booking) starts with no driver position or connectivity, an ended one has none
    const riderRide = (next: Ride | null) =>
      next && next.id === get().rider?.id && !isEndedRide(next.status)
        ? { rider: next }
        : { rider: next, position: null, connectivity: null };
    const snapshotRide = (held: Ride | null, snap: Ride | null) =>
      snap && held?.id === snap.id ? keepRide(held, snap) : snap;
    // The same choice for a read that says how each named ride stands: it wins a tie (ended places come rounded)
    const readRide = (mine: Ride | null, word: Ride | null) =>
      word && mine?.id === word.id ? keepRide(word, mine) : word;

    const empty = () => ({
      rider: null,
      driver: null,
      offer: null,
      position: null,
      connectivity: null,
      dismissedRiderIds: new Set<string>(),
      dismissedDriverIds: new Set<string>(),
    });
    return {
      ...empty(),
      reset: () => set(empty()),
      dismissRiderRide: id => {
        const { rider, dismissedRiderIds } = get();
        if (
          rider?.id === id &&
          isEndedRide(rider.status) &&
          !dismissedRiderIds.has(id)
        )
          set({ dismissedRiderIds: new Set(dismissedRiderIds).add(id) });
      },
      dismissDriverItem: id =>
        set({ dismissedDriverIds: new Set(get().dismissedDriverIds).add(id) }),
      // A command response (explicit side) is authoritative even for another ride: the held one's final event may
      // have been lost. Events keep the stricter rule (utils/ordering)
      applyRide: (ride, side) => {
        const { dismissedRiderIds, dismissedDriverIds } = get();
        // only ended rides are dismissed: a late event or answer must not bring one back
        if (dismissedRiderIds.has(ride.id) || dismissedDriverIds.has(ride.id))
          return;
        const to = side ?? sideOf(ride);
        const held = get()[to];
        const next = side && held?.id !== ride.id ? ride : keepRide(held, ride);
        set(to === 'driver' ? { driver: next } : riderRide(next));
      },
      applyOffer: offer => set({ offer: keepOffer(get().offer, offer) }),
      applyPosition: position => {
        const { rider, position: previous, connectivity } = get();
        if (position.rideId !== rider?.id || isEndedRide(rider.status)) return;
        const next = keepNewer(
          previous ?? undefined,
          position,
          p => p.recordedAt,
        );
        if (next === previous) return;
        set({
          position: next,
          connectivity:
            connectivity?.rideId === position.rideId && connectivity.stale
              ? { ...connectivity, stale: false }
              : connectivity,
        });
      },
      applyConnectivity: connectivity => {
        const { rider, connectivity: previous } = get();
        if (connectivity.rideId !== rider?.id || isEndedRide(rider.status))
          return;
        set({
          connectivity: keepConnectivity(previous ?? undefined, connectivity),
        });
      },
      applySnapshot: ({
        rider,
        driver,
        offer = null,
        held: named,
        connectivity,
      }) => {
        const mine = get();
        // Without `held` (an older server) an ended rider ride stays until dismissed
        const keepEndedRider =
          !named &&
          rider === null &&
          mine.rider &&
          isEndedRide(mine.rider.status) &&
          !mine.dismissedRiderIds.has(mine.rider.id);
        // An accepted offer is gone (the ride carries it). Still pending, yet not the live one: it timed out
        const past =
          named?.offer?.status === 'accepted' ? null : named?.offer ?? null;
        const word =
          offer ??
          (past?.status === 'pending'
            ? { ...past, status: 'expired' as const }
            : past);
        // Same offer, known as final: that status stays, the rest is the read's (rounded places) unless it is older
        const final =
          word && mine.offer?.id === word.id && mine.offer.status !== 'pending'
            ? mine.offer
            : null;
        set({
          ...riderRide(
            named
              ? readRide(mine.rider, rider ?? named.rider)
              : keepEndedRider
              ? mine.rider
              : snapshotRide(mine.rider, rider),
          ),
          driver: named
            ? readRide(mine.driver, driver ?? named.driver)
            : snapshotRide(mine.driver, driver),
          offer:
            word && final
              ? {
                  ...(word.status === 'pending' ? final : word),
                  status: final.status,
                }
              : word,
        });
        if (connectivity) get().applyConnectivity(connectivity);
      },
    };
  });
