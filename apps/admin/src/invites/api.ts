import {
  acceptStaffInviteSchema,
  adminInviteListPageSchema,
  staffInviteCreatedSchema,
  staffInviteItemSchema,
  type AcceptStaffInvite,
  type CreateStaffInvite,
  type OptionalStaffReason,
} from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, json, noContent, request } from '../auth/api';
import { strings } from '../strings/strings';

const invitesPath = '/admin/invites';
export const invitesKey = ['invites'] as const;

export function listInvites(client: QueryClient, cursor: string | null) {
  const query = cursor === null ? '' : `?${new URLSearchParams({ cursor })}`;
  return request(client, invitesPath + query, json(adminInviteListPageSchema));
}

export function createInvite(client: QueryClient, body: CreateStaffInvite) {
  // A stored idempotent replay would retain the raw token.
  return request(client, invitesPath, json(staffInviteCreatedSchema), { method: 'POST', body });
}

export function acceptInvite(client: QueryClient, body: AcceptStaffInvite) {
  return request(client, `${invitesPath}/accept`, noContent, { method: 'POST', body: acceptStaffInviteSchema.parse(body) });
}

export function revokeInvite(client: QueryClient, id: string, body: OptionalStaffReason, idempotencyKey: string) {
  return request(client, `${invitesPath}/${encodeURIComponent(id)}/revoke`, json(staffInviteItemSchema), {
    method: 'POST', body, idempotencyKey,
  });
}

export function inviteError(error: unknown, action?: 'create' | 'revoke') {
  const copy = strings.invites.errors;
  const status = error instanceof ApiError ? error.status : undefined;

  switch (status) {
    case 400: return copy.badRequest;
    case 403: return action === 'create' ? copy.roleForbidden : copy.forbidden;
    case 404: return copy.notFound;
    case 409:
      if (action === 'create') return copy.createConflict;
      if (action === 'revoke') return copy.revokeConflict;
      return copy.generic;
    default: return copy.generic;
  }
}
