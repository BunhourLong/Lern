import { z } from 'zod';

const noNul = (s: string) => !s.includes('\0');

// One permission per admin action (docs/admin-panel.md §3). Mirrored in SQL CHECKs on staff_role_permissions and
// admin_audit_log: a new one needs a migration too.
export const ADMIN_PERMISSIONS = [
  'drivers.view',
  'drivers.verify',
  'drivers.suspend',
  'drivers.unsuspend',
  'drivers.ban',
  'verification.media.view',
  'users.view',
  'users.phone.reveal',
  'users.force_logout',
  'users.note',
  'rides.view',
  'rides.trip_points.view',
  'rides.flags.resolve',
  'disputes.view',
  'disputes.resolve',
  'live.map.view',
  'ratecards.view',
  'ratecards.edit',
  'surge.view',
  'surge.edit',
  'app_config.edit',
  'ledger.view',
  'ledger.adjust',
  'staff.view',
  'staff.invite',
  'staff.manage',
  'roles.manage',
  'audit.view',
  'audit.export',
] as const;
export const adminPermissionSchema = z.enum(ADMIN_PERMISSIONS);
export type AdminPermission = z.infer<typeof adminPermissionSchema>;

// Roles are database rows the super admin edits; only super_admin is fixed
export const SUPER_ADMIN_ROLE_SLUG = 'super_admin';
export const STARTER_STAFF_ROLE_SLUGS = ['super_admin', 'ops_admin', 'customer_service', 'onboarding', 'finance', 'auditor'] as const;
export const staffRoleSlugSchema = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/);

// These actions store a written reason in the audit log (a CHECK on admin_audit_log mirrors the list)
export const REASON_REQUIRED_PERMISSIONS = ['drivers.ban', 'ledger.adjust', 'users.phone.reveal', 'roles.manage'] as const;
export const adminReasonSchema = z.string().trim().min(1).max(1000).refine(noNul, 'Must not contain a NUL byte');
