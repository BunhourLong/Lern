import { z } from 'zod';
import { adminReasonSchema } from './admin-rbac.schema';
import { driverProfileSchema } from './driver.schema';
import { driverVerificationStatusSchema, kycProviderSchema, verificationRefusalReasonSchema } from './driver-verification.schema';
import { rideHistoryItemSchema } from './ride.schema';

// Staff moves of a driver's verification: POST /admin/drivers/:userId/suspend | unsuspend | ban. Suspend and
// unsuspend take an optional internal note; a ban needs a written reason. Both go to the audit log only.
export const adminDriverNoteSchema = z.object({ reason: adminReasonSchema.optional() });
export type AdminDriverNote = z.infer<typeof adminDriverNoteSchema>;

export const banDriverSchema = z.object({ reason: adminReasonSchema });
export type BanDriver = z.infer<typeof banDriverSchema>;

// The driver's state after the move (and the snapshot a 409 carries)
export const adminDriverStateSchema = driverProfileSchema.pick({ verification: true, availability: true });
export type AdminDriverState = z.infer<typeof adminDriverStateSchema>;

// Read-only views of one driver: GET /admin/drivers/:userId[/verifications|rides|ratings|balance], each under its own
// permissions. The paged ones take the review queue's cursor and limit. No phone number anywhere.
export const adminDriverDetailSchema = driverProfileSchema
  .pick({ vehicleType: true, plate: true, verification: true, availability: true })
  .extend({ userId: z.uuid(), appliedAt: z.iso.datetime() });
export type AdminDriverDetail = z.infer<typeof adminDriverDetailSchema>;

// Newest first. The staff note, licence text, liveness prompt and who decided stay with the reviewers.
export const adminDriverVerificationHistoryPageSchema = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      provider: kycProviderSchema,
      status: driverVerificationStatusSchema,
      refusalReason: verificationRefusalReasonSchema.nullable(),
      createdAt: z.iso.datetime(),
      decidedAt: z.iso.datetime().nullable(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
export type AdminDriverVerificationHistoryPage = z.infer<typeof adminDriverVerificationHistoryPageSchema>;

// items are the finished rides; no places, rider or commission
export const adminDriverRideSchema = rideHistoryItemSchema.pick({ id: true, status: true, vehicleType: true, fare: true, createdAt: true });
export const adminDriverRidesPageSchema = z.object({
  current: adminDriverRideSchema.nullable(),
  items: z.array(adminDriverRideSchema),
  nextCursor: z.string().nullable(),
});
export type AdminDriverRidesPage = z.infer<typeof adminDriverRidesPageSchema>;

// Ratings the person got as the driver. count and average (two decimals) cover all of them, not the page.
export const adminDriverRatingsPageSchema = z.object({
  count: z.int().min(0),
  average: z.number().min(1).max(5).nullable(),
  items: z.array(z.object({ stars: z.int().min(1).max(5), comment: z.string().nullable(), createdAt: z.iso.datetime() })),
  nextCursor: z.string().nullable(),
});
export type AdminDriverRatingsPage = z.infer<typeof adminDriverRatingsPageSchema>;

// The KHR ledger's sum, as in the ledger: negative = the driver owes
export const adminDriverBalanceSchema = z.object({ balanceMinor: z.int(), currency: z.literal('KHR') });
export type AdminDriverBalance = z.infer<typeof adminDriverBalanceSchema>;
