import { z } from 'zod';
import { adminReasonSchema } from './admin-rbac.schema';
import { driverProfileSchema } from './driver.schema';

// Staff moves of a driver's verification: POST /admin/drivers/:userId/suspend | unsuspend | ban. Suspend and
// unsuspend take an optional internal note; a ban needs a written reason. Both go to the audit log only.
export const adminDriverNoteSchema = z.object({ reason: adminReasonSchema.optional() });
export type AdminDriverNote = z.infer<typeof adminDriverNoteSchema>;

export const banDriverSchema = z.object({ reason: adminReasonSchema });
export type BanDriver = z.infer<typeof banDriverSchema>;

// The driver's state after the move (and the snapshot a 409 carries)
export const adminDriverStateSchema = driverProfileSchema.pick({ verification: true, availability: true });
export type AdminDriverState = z.infer<typeof adminDriverStateSchema>;
