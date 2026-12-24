import { z } from 'zod';
import { adminDriverRatingsPageSchema, adminDriverRidesPageSchema } from './admin-drivers.schema';
import { adminReasonSchema } from './admin-rbac.schema';
import { phoneSchema } from './otp.schema';
import { pushLocaleSchema, pushPlatformSchema } from './push.schema';
import { roleSchema } from './user.schema';

// A POST, so the number never enters a URL: POST /admin/users/search
export const adminUserSearchSchema = z.object({ phone: phoneSchema });
export type AdminUserSearch = z.infer<typeof adminUserSearchSchema>;

// GET /admin/users/:userId. The phone is masked; a device's token is never sent.
export const adminUserDetailSchema = z.object({
  userId: z.uuid(),
  maskedPhone: z.string(),
  roles: z.array(roleSchema),
  createdAt: z.iso.datetime(),
  devices: z.array(z.object({ platform: pushPlatformSchema, locale: pushLocaleSchema, updatedAt: z.iso.datetime() })),
});
export type AdminUserDetail = z.infer<typeof adminUserDetailSchema>;

export const adminUserSearchResultSchema = z.object({ user: adminUserDetailSchema.nullable() });
export type AdminUserSearchResult = z.infer<typeof adminUserSearchResultSchema>;

// The full number, only against a written reason that goes to the audit log
export const revealUserPhoneSchema = z.object({ reason: adminReasonSchema });
export type RevealUserPhone = z.infer<typeof revealUserPhoneSchema>;
export const adminUserPhoneSchema = z.object({ phone: phoneSchema });
export type AdminUserPhone = z.infer<typeof adminUserPhoneSchema>;

// Staff notes about a user: append-only, same bounds as a written reason
export const createUserNoteSchema = z.object({ body: adminReasonSchema });
export type CreateUserNote = z.infer<typeof createUserNoteSchema>;
export const adminUserNoteSchema = z.object({ id: z.uuid(), body: z.string(), authorName: z.string(), createdAt: z.iso.datetime() });
export type AdminUserNote = z.infer<typeof adminUserNoteSchema>;
export const adminUserNotesPageSchema = z.object({ items: z.array(adminUserNoteSchema), nextCursor: z.string().nullable() });
export type AdminUserNotesPage = z.infer<typeof adminUserNotesPageSchema>;

// GET /admin/users/:userId/rides and /ratings: the driver page's shapes, for the person's rides as the rider
export const adminUserRidesPageSchema = adminDriverRidesPageSchema;
export type AdminUserRidesPage = z.infer<typeof adminUserRidesPageSchema>;
export const adminUserRatingsPageSchema = adminDriverRatingsPageSchema;
export type AdminUserRatingsPage = z.infer<typeof adminUserRatingsPageSchema>;
