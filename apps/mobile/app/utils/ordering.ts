import type { DriverConnectivity, Offer, Ride } from '@lern/contracts';

// What a client keeps when events arrive late, twice or out of order (at-least-once from any API instance).

const ENDED = new Set<Ride['status']>([
  'completed',
  'cancelled',
  'no_driver_found',
]);

export function isEndedRide(status: Ride['status']): boolean {
  return ENDED.has(status);
}

// Invariant 8: seq = version. Another ride replaces the held one only after the held one ended, so a late event of
// an old ride never hides the current one (one active ride per side).
export function keepRide(held: Ride | null, incoming: Ride): Ride {
  if (!held) return incoming;
  if (held.id !== incoming.id)
    return isEndedRide(held.status) ? incoming : held;
  return incoming.version > held.version ? incoming : held;
}

// Offers carry no seq: of two, the later expiresAt is newer. Within one, pending is first and every other status is
// final, so a final beats pending and the first final stays. A new pending offer means the held one ended (its
// event may be lost); a final of an offer no longer held is late.
export function keepOffer(held: Offer | null, incoming: Offer): Offer {
  if (!held) return incoming;
  if (held.id !== incoming.id)
    return Date.parse(incoming.expiresAt) < Date.parse(held.expiresAt) ||
      (incoming.status !== 'pending' && held.status === 'pending')
      ? held
      : incoming;
  return held.status === 'pending' ? incoming : held;
}

// For values ordered by a server or device instant (positions by recordedAt, connectivity by lastSeenAt)
export function keepNewer<T>(
  held: T | undefined,
  incoming: T,
  at: (x: T) => string,
): T {
  return !held || Date.parse(at(incoming)) > Date.parse(at(held))
    ? incoming
    : held;
}

// Within one ride. On an equal instant silent wins: without a new point a driver only goes from fresh to silent
export function keepConnectivity(
  held: DriverConnectivity | undefined,
  incoming: DriverConnectivity,
): DriverConnectivity {
  return incoming.stale && held?.lastSeenAt === incoming.lastSeenAt
    ? incoming
    : keepNewer(held, incoming, c => c.lastSeenAt);
}
