import {
  SUPER_ADMIN_ROLE_SLUG,
  staffRoleDetailSchema,
  staffRoleListResponseSchema,
  type CreateStaffRole,
  type DeleteStaffRole,
  type StaffRoleDetail,
  type UpdateStaffRole,
} from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, json, noContent, request } from '../auth/api';
import { strings } from '../strings/strings';

const rolesPath = '/admin/roles';
const rolePath = (id: string) => `${rolesPath}/${encodeURIComponent(id)}`;
export const rolesReadPermissions = ['staff.view', 'staff.invite', 'roles.manage'] as const;
export const rolesListKey = ['roles', 'list'] as const;
export const roleDetailKey = (id: string) => ['roles', 'detail', id] as const;

export function listStaffRoles(client: QueryClient) {
  return request(client, rolesPath, json(staffRoleListResponseSchema));
}

export function getRole(client: QueryClient, id: string) {
  return request(client, rolePath(id), json(staffRoleDetailSchema));
}

export function isSystemRole(role: StaffRoleDetail) {
  return role.isSystem || role.slug === SUPER_ADMIN_ROLE_SLUG;
}

export type RoleWrite =
  | { method: 'POST'; body: Omit<CreateStaffRole, 'assignableByRoleIds'> & { assignableByRoleIds?: string[] } }
  | { method: 'PATCH'; id: string; body: UpdateStaffRole }
  | { method: 'DELETE'; id: string; body: DeleteStaffRole };

export async function writeRole(client: QueryClient, action: RoleWrite, idempotencyKey: string) {
  const { method, body } = action;
  const path = action.method === 'POST' ? rolesPath : rolePath(action.id);
  const options = { method, body, idempotencyKey };
  if (method === 'DELETE') {
    await request(client, path, noContent, options);
    return null;
  }
  return request(client, path, json(staffRoleDetailSchema), options);
}

export function roleError(error: unknown, method?: RoleWrite['method']) {
  const copy = strings.roles.errors;
  const status = error instanceof ApiError ? error.status : undefined;

  switch (status) {
    case 400: return copy.badRequest;
    case 403: return copy.forbidden;
    case 404: return copy.notFound;
    case 409: return method === 'DELETE' ? copy.deleteConflict : copy.slugConflict;
    default: return copy.generic;
  }
}
