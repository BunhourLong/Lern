import {
  adminUserNoteSchema,
  adminUserPhoneSchema,
  adminUserSearchResultSchema,
  type AdminUserSearch,
} from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { json, request } from '../auth/api';

// Neither the search nor the reveal may go through TanStack: its mutation cache keeps the number past a 401
export function searchUser(client: QueryClient, body: AdminUserSearch) {
  return request(client, '/admin/users/search', json(adminUserSearchResultSchema), { method: 'POST', body });
}

export function revealPhone(client: QueryClient, userId: string, reason: string, idempotencyKey: string) {
  return request(client, `/admin/users/${userId}/phone/reveal`, json(adminUserPhoneSchema), {
    method: 'POST',
    body: { reason },
    idempotencyKey,
  });
}

export function addUserNote(client: QueryClient, userId: string, body: string, idempotencyKey: string) {
  return request(client, `/admin/users/${userId}/notes`, json(adminUserNoteSchema), {
    method: 'POST',
    body: { body },
    idempotencyKey,
  });
}
