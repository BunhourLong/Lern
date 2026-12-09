import {
  adminStaffListPageSchema,
  revokeAllStaffSessionsResponseSchema,
  staffAccountDetailSchema,
  type DisableStaff,
} from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, json, noContent, request } from '../auth/api';
import { strings } from '../strings/strings';

const staffPath = '/admin/staff';
export const staffListKey = ['staff', 'list'] as const;
export const staffDetailKey = (id: string) => ['staff', 'detail', id] as const;

export function listStaff(client: QueryClient, search: string, cursor: string | null) {
  const params = new URLSearchParams();
  if (search) params.set('search', search);
  if (cursor !== null) params.set('cursor', cursor);
  const query = params.size ? `?${params}` : '';
  return request(client, staffPath + query, json(adminStaffListPageSchema));
}

export function getStaff(client: QueryClient, id: string) {
  return request(client, `${staffPath}/${encodeURIComponent(id)}`, json(staffAccountDetailSchema));
}

export type StaffAction =
  | { type: 'disable'; body: DisableStaff }
  | { type: 'enable' }
  | { type: 'kill'; sessionId: string }
  | { type: 'revokeAll' };

export async function writeStaff(client: QueryClient, id: string, action: StaffAction, idempotencyKey: string) {
  const path = `${staffPath}/${encodeURIComponent(id)}`;
  const post = { method: 'POST', idempotencyKey } as const;

  switch (action.type) {
    case 'disable': {
      const detail = await request(client, `${path}/disable`, json(staffAccountDetailSchema), { ...post, body: action.body });
      return { type: action.type, detail } as const;
    }
    case 'enable': {
      const detail = await request(client, `${path}/enable`, json(staffAccountDetailSchema), { ...post, body: {} });
      return { type: action.type, detail } as const;
    }
    case 'kill':
      await request(client, `${path}/sessions/${encodeURIComponent(action.sessionId)}`, noContent, { method: 'DELETE', idempotencyKey });
      return { type: action.type } as const;
    case 'revokeAll': {
      const { revokedCount } = await request(client, `${path}/sessions/revoke-all`, json(revokeAllStaffSessionsResponseSchema), { ...post, body: {} });
      return { type: action.type, revokedCount } as const;
    }
  }
}

export function staffError(error: unknown) {
  const copy = strings.staff.errors;
  const status = error instanceof ApiError ? error.status : undefined;

  switch (status) {
    case 403: return copy.forbidden;
    case 404: return copy.notFound;
    case 409: return copy.conflict;
    default: return copy.generic;
  }
}
