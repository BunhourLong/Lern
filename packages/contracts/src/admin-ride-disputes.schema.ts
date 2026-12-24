import { z } from 'zod';
import { adminReasonSchema } from './admin-rbac.schema';
import { adminRideFlagListQuerySchema } from './admin-ride-flags.schema';
import { rideStatusSchema } from './ride.schema';

// GET /admin/ride-disputes/:disputeId, and each row of the list. No person or place; the ride page has those, under its
// own rules.
export const adminRideDisputeSchema = z.object({
  id: z.uuid(),
  rideId: z.uuid(),
  rideStatus: rideStatusSchema,
  description: z.string(),
  // NULL once customers can open one (M11.6): an older admin tab must not break on it
  openedByName: z.string().nullable(),
  createdAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
  resolvedByName: z.string().nullable(),
  resolutionReason: z.string().nullable(),
});
export type AdminRideDispute = z.infer<typeof adminRideDisputeSchema>;

export const adminRideDisputesPageSchema = z.object({ items: z.array(adminRideDisputeSchema), nextCursor: z.string().nullable() });
export type AdminRideDisputesPage = z.infer<typeof adminRideDisputesPageSchema>;

export const adminRideDisputeListQuerySchema = adminRideFlagListQuerySchema;
export type AdminRideDisputeListQuery = z.infer<typeof adminRideDisputeListQuerySchema>;

// POST /admin/ride-disputes
export const openRideDisputeSchema = z.object({ rideId: z.uuid(), description: adminReasonSchema });
export type OpenRideDispute = z.infer<typeof openRideDisputeSchema>;

// POST /admin/ride-disputes/:disputeId/resolve
export const resolveRideDisputeSchema = z.object({ reason: adminReasonSchema });
export type ResolveRideDispute = z.infer<typeof resolveRideDisputeSchema>;
