import { z } from 'zod';
import { adminPermissionSchema, adminReasonSchema, staffRoleSlugSchema } from './admin-rbac.schema';

const noNul = (s: string) => !s.includes('\0');
// A repeat would hit a primary key (23505, a 500) instead of a 400
const unique = (items: readonly string[]) => new Set(items).size === items.length;

export const staffRoleNameSchema = z.string().trim().min(1).max(100).refine(noNul, 'Must not contain a NUL byte');
export const staffRoleDescriptionSchema = z.string().trim().max(500).refine(noNul, 'Must not contain a NUL byte');
const permissionsSchema = z.array(adminPermissionSchema).refine(unique, 'Permissions must not repeat');
// Lowercased first: Postgres reads an uppercase uuid as the same role
const roleIdsSchema = z
  .array(z.uuid().transform((id) => id.toLowerCase()))
  .max(100)
  .refine(unique, 'Role ids must not repeat');

// GET /admin/roles(/:id). assignableByRoleIds: the roles whose holders may invite into this one. Arrays are sorted.
export const staffRoleDetailSchema = z.object({
  id: z.uuid(),
  slug: staffRoleSlugSchema,
  name: z.string(),
  description: z.string(),
  isSystem: z.boolean(),
  permissions: z.array(adminPermissionSchema),
  assignableByRoleIds: z.array(z.uuid()),
  assignedStaffCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type StaffRoleDetail = z.infer<typeof staffRoleDetailSchema>;

export const staffRoleListResponseSchema = z.object({ items: z.array(staffRoleDetailSchema) });
export type StaffRoleListResponse = z.infer<typeof staffRoleListResponseSchema>;

// Every role write is audited under roles.manage, which needs a written reason
export const createStaffRoleSchema = z.object({
  slug: staffRoleSlugSchema,
  name: staffRoleNameSchema,
  description: staffRoleDescriptionSchema.default(''),
  permissions: permissionsSchema,
  assignableByRoleIds: roleIdsSchema.default([]),
  reason: adminReasonSchema,
});
export type CreateStaffRole = z.infer<typeof createStaffRoleSchema>;

// A field left out keeps its value; a given array replaces the whole set
export const updateStaffRoleSchema = z
  .object({
    slug: staffRoleSlugSchema.optional(),
    name: staffRoleNameSchema.optional(),
    description: staffRoleDescriptionSchema.optional(),
    permissions: permissionsSchema.optional(),
    assignableByRoleIds: roleIdsSchema.optional(),
    reason: adminReasonSchema,
  })
  .refine((patch) => Object.entries(patch).some(([key, v]) => key !== 'reason' && v !== undefined), 'Nothing to change');
export type UpdateStaffRole = z.infer<typeof updateStaffRoleSchema>;

export const deleteStaffRoleSchema = z.object({ reason: adminReasonSchema });
export type DeleteStaffRole = z.infer<typeof deleteStaffRoleSchema>;
