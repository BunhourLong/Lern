import { z } from 'zod';
import { adminDriverRideSchema } from './admin-drivers.schema';
import { pointSchema } from './geo.schema';
import { cancelReasonSchema, DRIVER_RESTRICTED_REASON, receiptSchema, rideActorSchema, rideStatusSchema } from './ride.schema';

// GET /admin/rides/:rideId: stored snapshots only. No places (those are coordinates, see trip points), commission or
// staff identity: a staff cancel reads as actor 'admin', and who it was is in the audit log.
export const adminRideDetailSchema = adminDriverRideSchema.extend({
  ...receiptSchema.pick({ distanceM: true, durationS: true, surgeBp: true, lines: true }).shape,
  riderId: z.uuid(),
  driverId: z.uuid().nullable(),
  cancelReason: z.enum([...cancelReasonSchema.options, DRIVER_RESTRICTED_REASON]).nullable(),
  timeline: z.array(z.object({ seq: z.int().positive(), status: rideStatusSchema, actor: rideActorSchema, at: z.iso.datetime() })),
});
export type AdminRideDetail = z.infer<typeof adminRideDetailSchema>;

// GET /admin/rides/:rideId/trip-points: every coordinate staff may read about a ride. points are oldest first;
// truncated says later ones were left out.
export const adminRideTripPointsSchema = z.object({
  pickup: pointSchema,
  dropoff: pointSchema,
  points: z.array(pointSchema.extend({ recordedAt: z.iso.datetime() })),
  truncated: z.boolean(),
});
export type AdminRideTripPoints = z.infer<typeof adminRideTripPointsSchema>;
