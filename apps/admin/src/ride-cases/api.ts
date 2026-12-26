import type { AdminPermission, AdminRideFlag } from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { accountKey, statusOf, unknownOutcome } from '../accounts/api';
import { ApiError, json, request } from '../auth/api';
import { strings } from '../strings/strings';

export type CaseArea = 'ride-flags' | 'ride-disputes';

export type RideCase = Pick<
  AdminRideFlag,
  'id' | 'rideId' | 'rideStatus' | 'createdAt' | 'resolvedAt' | 'resolvedByName' | 'resolutionReason'
>;

export type CaseStatus = 'open' | 'resolved' | 'all';

export const casePermissions: Record<CaseArea, { all: readonly AdminPermission[] }> = {
  'ride-flags': { all: ['rides.view', 'rides.flags.resolve'] },
  'ride-disputes': { all: ['rides.view', 'disputes.view'] },
};

export const resolvePermission: Record<CaseArea, AdminPermission> = {
  'ride-flags': 'rides.flags.resolve',
  'ride-disputes': 'disputes.resolve',
};

const alreadyResolvedCode: Record<CaseArea, string> = {
  'ride-flags': 'FLAG_ALREADY_RESOLVED',
  'ride-disputes': 'DISPUTE_ALREADY_RESOLVED',
};

export const caseListKey = (area: CaseArea, status: CaseStatus, rideId: string | undefined) =>
  [area, 'list', status, rideId] as const;
export const caseDetailKey = (area: CaseArea, id: string) => accountKey(area, id, 'detail');

export function listCases<Page>(
  client: QueryClient,
  area: CaseArea,
  schema: { parse(value: unknown): Page },
  status: CaseStatus,
  rideId: string | undefined,
  cursor: string | null,
) {
  const params = new URLSearchParams();
  if (status !== 'all') params.set('status', status);
  if (rideId) params.set('rideId', rideId);
  if (cursor !== null) params.set('cursor', cursor);
  const query = params.toString();
  return request(client, `/admin/${area}${query ? `?${query}` : ''}`, json(schema)).catch((error: unknown) => {
    // Refused: drop the cached rows, or a later failure of another kind brings them back.
    if (statusOf(error) === 403) {
      for (const cached of client.getQueryCache().findAll({ queryKey: [area, 'list'] })) {
        cached.setState({ data: undefined });
      }
    }
    throw error;
  });
}

export function resolveCase<T extends RideCase>(
  client: QueryClient,
  area: CaseArea,
  schema: { parse(value: unknown): T },
  id: string,
  reason: string,
  key: string,
): Promise<T> {
  return request(client, `/admin/${area}/${id}/resolve`, json(schema), {
    method: 'POST',
    body: { reason },
    idempotencyKey: key,
  });
}

// A 409 is unknown unless the server says the record was already resolved: any other 409 leaves the outcome open.
export function unclearOutcome(error: unknown, area: CaseArea) {
  const code = error instanceof ApiError ? error.code : undefined;
  return unknownOutcome(error) || (statusOf(error) === 409 && code !== alreadyResolvedCode[area]);
}

export function resolveError(error: unknown, area: CaseArea) {
  const copy = strings[area].resolution.errors;
  if (unclearOutcome(error, area)) return copy.unknown;
  switch (statusOf(error)) {
    case 409: return copy.alreadyResolved;
    case 403: return copy.forbidden;
    case 404: return copy.notFound;
    default: return strings['ride-flags'].resolution.errors.refused;
  }
}
