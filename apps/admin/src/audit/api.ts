import { adminAuditLogPageSchema, adminAuditLogQuerySchema, type AdminAuditLogQuery } from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, json, request } from '../auth/api';
import { strings } from '../strings/strings';

export type AuditFilters = Omit<AdminAuditLogQuery, 'cursor' | 'limit'>;

export const auditLogKey = (filters: AuditFilters) => ['audit', 'list', filters] as const;

export async function listAuditLogs(client: QueryClient, filters: AuditFilters, cursor: string | null) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) {
    if (value !== undefined) params.set(name, value);
  }
  if (cursor !== null) params.set('cursor', adminAuditLogQuerySchema.shape.cursor.unwrap().parse(cursor));
  const query = params.size ? `?${params}` : '';
  return request(client, '/admin/audit-logs' + query, json(adminAuditLogPageSchema));
}

export function auditError(error: unknown) {
  const copy = strings.audit.errors;
  const status = error instanceof ApiError ? error.status : undefined;

  switch (status) {
    case 400: return copy.badRequest;
    case 403: return copy.forbidden;
    default: return copy.generic;
  }
}
