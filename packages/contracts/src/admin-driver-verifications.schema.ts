import { z } from 'zod';
import { adminReasonSchema } from './admin-rbac.schema';
import { driverVerificationSchema } from './driver.schema';
import { driverVerificationStatusSchema, kycProviderSchema, livenessPromptSchema } from './driver-verification.schema';

// GET /admin/driver-verifications: the attempts waiting for a decision (submitted), oldest first. Times are ISO-8601 UTC
// in ms; cursor is an opaque token the server made.
export const adminDriverVerificationListQuerySchema = z.object({
  // base64url only: Buffer.from(…, 'base64url') skips other characters, so a mangled token would still decode
  cursor: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminDriverVerificationListQuery = z.infer<typeof adminDriverVerificationListQuerySchema>;

export const adminDriverVerificationItemSchema = z.object({
  id: z.uuid(),
  driverId: z.uuid(),
  provider: kycProviderSchema,
  createdAt: z.iso.datetime(),
});
export type AdminDriverVerificationItem = z.infer<typeof adminDriverVerificationItemSchema>;

export const adminDriverVerificationListPageSchema = z.object({
  items: z.array(adminDriverVerificationItemSchema),
  nextCursor: z.string().nullable(),
});
export type AdminDriverVerificationListPage = z.infer<typeof adminDriverVerificationListPageSchema>;

// One attempt as a reviewer sees it: the raw licence QR text as the driver's app scanned it (the server never fetches
// or parses it), who decided and when, and the driver's current verification state. No phone number.
export const adminDriverVerificationDetailSchema = adminDriverVerificationItemSchema.extend({
  status: driverVerificationStatusSchema,
  livenessPrompt: livenessPromptSchema.nullable(),
  licenceQrText: z.string().nullable(),
  expiresAt: z.iso.datetime(),
  decisionReason: z.string().nullable(),
  decidedBy: z.uuid().nullable(),
  decidedAt: z.iso.datetime().nullable(),
  driver: z.object({ userId: z.uuid(), verification: driverVerificationSchema }),
});
export type AdminDriverVerificationDetail = z.infer<typeof adminDriverVerificationDetailSchema>;

// Approve: an optional internal note, audit only (never shown to the driver)
export const approveDriverVerificationSchema = z.object({ reason: adminReasonSchema.optional() });
export type ApproveDriverVerification = z.infer<typeof approveDriverVerificationSchema>;

// Refuse: the reason is required and the driver sees it
export const refuseDriverVerificationSchema = z.object({ reason: adminReasonSchema });
export type RefuseDriverVerification = z.infer<typeof refuseDriverVerificationSchema>;

// POST /admin/driver-verifications/:id/media/:slot/view. url is a path on this API that streams one capture; it works
// only with the same staff session, until expiresAt.
export const adminVerificationMediaViewSchema = z.object({
  url: z.string(),
  contentType: z.string(),
  expiresAt: z.iso.datetime(),
});
export type AdminVerificationMediaView = z.infer<typeof adminVerificationMediaViewSchema>;
