import { adminRideFlagSchema, adminRideFlagsPageSchema, type AdminRideFlag } from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { accountKey, statusOf, unknownOutcome } from '../accounts/api';
import { ApiError, json, request } from '../auth/api';
import { strings } from '../strings/strings';

export const flagPermissions = { all: ['rides.view', 'rides.flags.resolve'] } as const;

export type FlagStatus = 'open' | 'resolved' | 'all';

export const flagListKey = (status: FlagStatus, rideId: string | undefined) =>
  ['ride-flags', 'list', status, rideId] as const;
export const flagDetailKey = (flagId: string) => accountKey('ride-flags', flagId, 'detail');

export function listFlags(client: QueryClient, status: FlagStatus, rideId: string | undefined, cursor: string | null) {
  const params = new URLSearchParams();
  if (status !== 'all') params.set('status', status);
  if (rideId) params.set('rideId', rideId);
  if (cursor !== null) params.set('cursor', cursor);
  const query = params.toString();
  return request(client, `/admin/ride-flags${query ? `?${query}` : ''}`, json(adminRideFlagsPageSchema)).catch((error: unknown) => {
    // Refused: drop the cached rows, or a later failure of another kind brings them back.
    if (statusOf(error) === 403) {
      for (const cached of client.getQueryCache().findAll({ queryKey: ['ride-flags', 'list'] })) {
        cached.setState({ data: undefined });
      }
    }
    throw error;
  });
}

export function resolveFlag(client: QueryClient, flagId: string, reason: string, key: string): Promise<AdminRideFlag> {
  return request(client, `/admin/ride-flags/${flagId}/resolve`, json(adminRideFlagSchema), {
    method: 'POST',
    body: { reason },
    idempotencyKey: key,
  });
}

// A 409 is unknown unless the server says the flag was already resolved: any other 409 leaves the outcome open.
export function unclearOutcome(error: unknown) {
  const code = error instanceof ApiError ? error.code : undefined;
  return unknownOutcome(error) || (statusOf(error) === 409 && code !== 'FLAG_ALREADY_RESOLVED');
}

export function resolveError(error: unknown) {
  const copy = strings['ride-flags'].resolution.errors;
  if (unclearOutcome(error)) return copy.unknown;
  switch (statusOf(error)) {
    case 409: return copy.alreadyResolved;
    case 403: return copy.forbidden;
    case 404: return copy.notFound;
    default: return copy.refused;
  }
}
