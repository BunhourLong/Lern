import { adminDriverStateSchema, type AdminDriverRidesPage, type AdminDriverState } from '@lern/contracts';
import { useInfiniteQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError, json, noContent, request } from '../auth/api';
import { strings } from '../strings/strings';

export type Area = 'drivers' | 'users' | 'rides' | 'ride-flags' | 'ride-disputes';
export type AccountSection = 'verifications' | 'rides' | 'ratings' | 'balance' | 'notes';
export const accountKey = (area: Area, userId: string, part: 'detail' | AccountSection) => [area, userId, part] as const;

export function getAccount<T>(
  client: QueryClient,
  area: Area,
  userId: string,
  part: 'detail' | AccountSection,
  schema: { parse(value: unknown): T },
  cursor: string | null = null,
) {
  const path = part === 'detail' ? '' : `/${part}`;
  const query = cursor === null ? '' : `?${new URLSearchParams({ cursor })}`;
  return request(client, `/admin/${area}/${userId}${path}${query}`, json(schema)).catch((error: unknown) => {
    // Refused: drop the cached data, or a later failure of another kind brings it back. Every read also needs the
    // detail's permission, so a refused detail drops the sections' data too.
    if (statusOf(error) === 403 || statusOf(error) === 404) {
      const queryKey = part === 'detail' ? [area, userId] : accountKey(area, userId, part);
      for (const cached of client.getQueryCache().findAll({ queryKey })) cached.setState({ data: undefined });
    }
    throw error;
  });
}

export function useAccountPages<Page extends { nextCursor: string | null }>(
  area: Area,
  userId: string,
  part: AccountSection,
  schema: { parse(value: unknown): Page },
  enabled = true,
) {
  const client = useQueryClient();
  return useInfiniteQuery({
    queryKey: accountKey(area, userId, part),
    queryFn: ({ pageParam }) => getAccount(client, area, userId, part, schema, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
    enabled,
  });
}

// The finished list is read after the current ride, so it wins
export function currentRide({ current }: AdminDriverRidesPage, finished: AdminDriverRidesPage['items']) {
  return current && !finished.some((ride) => ride.id === current.id) ? current : null;
}

export type DriverAction = 'suspend' | 'unsuspend' | 'ban' | 'forceLogout';

// A move answers the new state; force logout answers nothing
export function actOnDriver(
  client: QueryClient,
  userId: string,
  action: DriverAction,
  body: object,
  idempotencyKey: string,
): Promise<AdminDriverState | void> {
  const options = { method: 'POST' as const, body, idempotencyKey };
  return action === 'forceLogout'
    ? request(client, `/admin/users/${userId}/force-logout`, noContent, options)
    : request(client, `/admin/drivers/${userId}/${action}`, json(adminDriverStateSchema), options);
}

export const statusOf = (error: unknown) => (error instanceof ApiError ? error.status : undefined);

// No answer, a server failure or an unreadable success: the write may have committed
export const unknownOutcome = (error: unknown) => (statusOf(error) ?? 500) >= 500;

export function actionError(error: unknown, action: DriverAction) {
  const copy = strings.accountActions.errors;
  if (unknownOutcome(error)) return action === 'forceLogout' ? copy.unknownSignOut : copy.unknown;
  const { status, code } = error as ApiError;
  switch (status) {
    case 403: return copy.forbidden;
    case 404: return copy.notFound;
    case 409:
      if (code === 'DRIVER_STATE') return copy.state;
      if (code === 'DRIVER_BUSY') return copy.busy;
      return code === 'DRIVER_IN_PROGRESS' ? copy.inProgress : copy.unknown;
    default: return copy.refused;
  }
}

export function loadError(error: unknown, area: Area) {
  const copy = strings[area];
  switch (statusOf(error)) {
    case 403: return copy.forbidden;
    case 404: return copy.notFound;
    default: return copy.generic;
  }
}
