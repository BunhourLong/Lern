import { z } from 'zod';
import { staffEmailSchema, staffPasswordSchema } from './admin-auth.schema';

const lowerUuid = z.uuid().transform((id) => id.toLowerCase());

// expired: still open, past expires_at (it keeps blocking a new invite to that email until revoked or replaced)
export const staffInviteStatusSchema = z.enum(['open', 'accepted', 'revoked', 'expired']);
export type StaffInviteStatus = z.infer<typeof staffInviteStatusSchema>;

// POST /admin/invites. ttlHours: how long the link works, up to a week.
export const createStaffInviteSchema = z.object({
  email: staffEmailSchema,
  displayName: z.string().trim().min(1).max(200).refine((s) => !s.includes('\0'), 'Must not contain a NUL byte'),
  roleId: lowerUuid,
  ttlHours: z.number().int().min(1).max(168).default(72),
});
export type CreateStaffInvite = z.infer<typeof createStaffInviteSchema>;

// Never the token or its hash; times are ISO-8601 UTC in ms
export const staffInviteItemSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  roleId: z.uuid(),
  invitedBy: z.uuid(),
  status: staffInviteStatusSchema,
  expiresAt: z.iso.datetime(),
  acceptedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type StaffInviteItem = z.infer<typeof staffInviteItemSchema>;

// The only answer carrying the raw token (32 random bytes, base64url): it goes into the invite link, never stored
export const staffInviteCreatedSchema = staffInviteItemSchema.extend({ token: z.string() });
export type StaffInviteCreated = z.infer<typeof staffInviteCreatedSchema>;

// Newest first; cursor is an opaque token the server made
export const adminInviteListQuerySchema = z.object({
  status: staffInviteStatusSchema.optional(),
  // base64url only: Buffer.from(…, 'base64url') skips other characters, so a mangled token would still decode
  cursor: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminInviteListQuery = z.infer<typeof adminInviteListQuerySchema>;

export const adminInviteListPageSchema = z.object({ items: z.array(staffInviteItemSchema), nextCursor: z.string().nullable() });
export type AdminInviteListPage = z.infer<typeof adminInviteListPageSchema>;

// POST /admin/invites/accept, public: the invitee sets a password, then signs in (and passes MFA) like any staff member
export const acceptStaffInviteSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  password: staffPasswordSchema,
});
export type AcceptStaffInvite = z.infer<typeof acceptStaffInviteSchema>;
