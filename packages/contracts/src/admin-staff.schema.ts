import { z } from 'zod';
import { adminReasonSchema, staffRoleSlugSchema } from './admin-rbac.schema';

// Lowercased first: Postgres reads an uppercase uuid as the same row
const lowerUuid = z.uuid().transform((id) => id.toLowerCase());
const unique = (items: readonly string[]) => new Set(items).size === items.length;

export const staffStatusSchema = z.enum(['active', 'disabled']);
export type StaffStatus = z.infer<typeof staffStatusSchema>;

export const staffRoleRefSchema = z.object({ id: z.uuid(), slug: staffRoleSlugSchema, name: z.string(), isSystem: z.boolean() });

// A live session (not revoked, expired or idle past 30 min). Never its token hash or CSRF token.
export const staffSessionItemSchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  createdIp: z.string().nullable(),
  userAgent: z.string().nullable(),
});
export type StaffSessionItem = z.infer<typeof staffSessionItemSchema>;

// GET /admin/staff items. isSuperAdmin is the effective one (flag and role); times are ISO-8601 UTC in ms.
export const staffAccountItemSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  status: staffStatusSchema,
  isSuperAdmin: z.boolean(),
  linkedUserId: z.uuid().nullable(),
  disabledAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  roles: z.array(staffRoleRefSchema),
  activeSessionCount: z.number().int().min(0),
});
export type StaffAccountItem = z.infer<typeof staffAccountItemSchema>;

export const staffAccountDetailSchema = staffAccountItemSchema.extend({ activeSessions: z.array(staffSessionItemSchema) });
export type StaffAccountDetail = z.infer<typeof staffAccountDetailSchema>;

// Newest first; search matches email or display name; cursor is an opaque token the server made
export const adminStaffListQuerySchema = z.object({
  status: staffStatusSchema.optional(),
  roleId: lowerUuid.optional(),
  search: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((s) => !s.includes('\0'), 'Must not contain a NUL byte')
    .optional(),
  // base64url only: Buffer.from(…, 'base64url') skips other characters, so a mangled token would still decode
  cursor: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminStaffListQuery = z.infer<typeof adminStaffListQuerySchema>;

export const adminStaffListPageSchema = z.object({ items: z.array(staffAccountItemSchema), nextCursor: z.string().nullable() });
export type AdminStaffListPage = z.infer<typeof adminStaffListPageSchema>;

export const disableStaffSchema = z.object({ reason: adminReasonSchema });
export type DisableStaff = z.infer<typeof disableStaffSchema>;

// enable and sessions/revoke-all
export const optionalStaffReasonSchema = z.object({ reason: adminReasonSchema.optional() });
export type OptionalStaffReason = z.infer<typeof optionalStaffReasonSchema>;

// The whole set of the staff member's roles; a repeat would hit the assignment's primary key (a 500) instead of a 400
export const replaceStaffRolesSchema = z.object({
  roleIds: z.array(lowerUuid).max(100).refine(unique, 'Role ids must not repeat'),
  reason: adminReasonSchema,
});
export type ReplaceStaffRoles = z.infer<typeof replaceStaffRolesSchema>;

// null unlinks
export const updateStaffLinkedUserSchema = z.object({ linkedUserId: lowerUuid.nullable(), reason: adminReasonSchema.optional() });
export type UpdateStaffLinkedUser = z.infer<typeof updateStaffLinkedUserSchema>;

export const revokeAllStaffSessionsResponseSchema = z.object({ revokedCount: z.number().int().min(0) });
export type RevokeAllStaffSessionsResponse = z.infer<typeof revokeAllStaffSessionsResponseSchema>;
