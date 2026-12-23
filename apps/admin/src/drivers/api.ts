import type { QueryClient } from '@tanstack/react-query';
import { ApiError, json, request } from '../auth/api';
import { strings } from '../strings/strings';

export type DriverSection = 'verifications' | 'rides' | 'ratings' | 'balance';
export const driverKey = (userId: string, part: 'detail' | DriverSection) => ['drivers', userId, part] as const;

export function getDriver<T>(
  client: QueryClient,
  userId: string,
  part: 'detail' | DriverSection,
  schema: { parse(value: unknown): T },
  cursor: string | null = null,
) {
  const path = part === 'detail' ? '' : `/${part}`;
  const query = cursor === null ? '' : `?${new URLSearchParams({ cursor })}`;
  return request(client, `/admin/drivers/${userId}${path}${query}`, json(schema)).catch((error: unknown) => {
    // Refused: drop the cached data, or a later failure of another kind brings it back. Every read also needs the
    // detail's permission, so a refused detail drops the sections' data too.
    if (statusOf(error) === 403 || statusOf(error) === 404) {
      const queryKey = part === 'detail' ? ['drivers', userId] : driverKey(userId, part);
      for (const cached of client.getQueryCache().findAll({ queryKey })) cached.setState({ data: undefined });
    }
    throw error;
  });
}

const statusOf = (error: unknown) => (error instanceof ApiError ? error.status : undefined);

export function loadError(error: unknown) {
  const copy = strings.drivers;
  switch (statusOf(error)) {
    case 403: return copy.forbidden;
    case 404: return copy.notFound;
    default: return copy.generic;
  }
}
