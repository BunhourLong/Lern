import { z } from 'zod';
import { adminDriverVerificationListQuerySchema } from './admin-driver-verifications.schema';
import { adminReasonSchema } from './admin-rbac.schema';
import { rideStatusSchema } from './ride.schema';

export const rideFlagReasonSchema = z.enum(['no_heartbeat', 'over_cap']);
export type RideFlagReason = z.infer<typeof rideFlagReasonSchema>;

// GET /admin/ride-flags/:flagId, and each row of the list: a trip the reconciler wants staff to look at. No person or
// place; the ride page has those, under its own rules.
export const adminRideFlagSchema = z.object({
  id: z.string(),
  rideId: z.uuid(),
  rideStatus: rideStatusSchema,
  reason: rideFlagReasonSchema,
  createdAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
  resolvedByName: z.string().nullable(),
  resolutionReason: z.string().nullable(),
});
export type AdminRideFlag = z.infer<typeof adminRideFlagSchema>;

export const adminRideFlagsPageSchema = z.object({ items: z.array(adminRideFlagSchema), nextCursor: z.string().nullable() });
export type AdminRideFlagsPage = z.infer<typeof adminRideFlagsPageSchema>;

export const adminRideFlagListQuerySchema = adminDriverVerificationListQuerySchema.extend({
  status: z.enum(['open', 'resolved']).optional(),
  rideId: z.uuid().optional(),
});
export type AdminRideFlagListQuery = z.infer<typeof adminRideFlagListQuerySchema>;

// POST /admin/ride-flags/:flagId/resolve
export const resolveRideFlagSchema = z.object({ reason: adminReasonSchema });
export type ResolveRideFlag = z.infer<typeof resolveRideFlagSchema>;
