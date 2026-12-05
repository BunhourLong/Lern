import {
  adminReasonSchema,
  type AdminPermission,
  REASON_REQUIRED_PERMISSIONS,
  staffRoleSlugSchema,
  SUPER_ADMIN_ROLE_SLUG,
} from '@lern/contracts';

// Attribute rules (docs/admin-panel.md §3): they narrow what a permission allows by the facts of the request

// invitableRoleIds: the roles this one may invite into (staff_role_assignable_by.assigner_role_id = id)
export type StaffRole = {
  id: string;
  slug: string;
  isSystem: boolean;
  permissions: readonly AdminPermission[];
  invitableRoleIds: readonly string[];
};

// What the guard loads per request. isSuperAdmin needs both staff_users.is_super_admin and the super_admin role.
export type StaffActor = {
  staffUserId: string;
  linkedUserId: string | null;
  isSuperAdmin: boolean;
  roles: readonly StaffRole[];
  permissions: readonly AdminPermission[];
};

const DAY_MS = 86_400_000;
const isFixedRole = (r: { slug: string; isSystem: boolean }) => r.isSystem || r.slug === SUPER_ADMIN_ROLE_SLUG;
const holdsAll = (actor: StaffActor, perms: readonly AdminPermission[]) => perms.every((p) => actor.permissions.includes(p));

// shortcut: only customer_service is windowed (90 days), by slug; promote to staff_roles.rides_window_days if CS splits
// into several windowed roles
export function rideWindowDaysForStaff(actor: StaffActor): { allowed: false } | { allowed: true; maxAgeDays: number | null } {
  const granting = actor.roles.filter((r) => r.permissions.includes('rides.view'));
  if (!granting.length) return { allowed: false };
  // Only another role that itself grants rides.view lifts the window
  if (actor.isSuperAdmin || granting.some((r) => r.slug !== 'customer_service')) return { allowed: true, maxAgeDays: null };
  return { allowed: true, maxAgeDays: 90 };
}

// A windowed actor may only make or touch a role that sees rides if it is the windowed role itself, or rides.view
// would hand out (or take over) history beyond the actor's own 90 days
function withinRideScope(actor: StaffActor, role: { slug: string; permissions: readonly AdminPermission[] }): boolean {
  if (!role.permissions.includes('rides.view')) return true;
  const w = rideWindowDaysForStaff(actor);
  return w.allowed && (w.maxAgeDays === null || role.slug === 'customer_service');
}

// Invite delegations are authority too: no one hands out, or touches a role carrying, delegations they can't use
// themselves (a delegation is dormant without staff.invite, but would wake up next to someone else's)
function withinInviteScope(actor: StaffActor, role: Pick<StaffRole, 'invitableRoleIds'>): boolean {
  if (!role.invitableRoleIds.length || actor.isSuperAdmin) return true;
  if (!actor.permissions.includes('staff.invite')) return false;
  const mine = new Set(actor.roles.flatMap((r) => r.invitableRoleIds));
  return role.invitableRoleIds.every((id) => mine.has(id));
}

export function isWithinRideWindow(rideCreatedAt: Date, now: Date, maxAgeDays: number | null): boolean {
  if (Number.isNaN(rideCreatedAt.getTime()) || Number.isNaN(now.getTime())) return false;
  return maxAgeDays === null || rideCreatedAt.getTime() >= now.getTime() - maxAgeDays * DAY_MS;
}

// A fixed *** hides whether the number has 8 or 9 subscriber digits; anything else is masked whole
export function maskPhone(phone: string): string {
  const m = /^\+855([1-9]\d)\d{3,4}(\d{3})$/.exec(phone);
  return m ? `+855 ${m[1]} *** ${m[2]}` : '***';
}

export function canRevealPhone(actor: StaffActor, reason: string | null | undefined): boolean {
  return actor.permissions.includes('users.phone.reveal') && adminReasonSchema.safeParse(reason).success;
}

// Postgres reads uppercase, {braced} and hyphenless (or oddly hyphenated) uuids as the same value, so compare canonical
// forms or /admin/staff/<SELF-ID-UPPERCASE> slips past
function canonicalUuid(s: string | null | undefined): string | null {
  if (typeof s !== 'string') return null;
  const hex = s.trim().replace(/^\{(.*)\}$/, '$1').replaceAll('-', '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
}

// No one acts on their own staff account or their own rider/driver account (drivers.user_id = users.id), super admin included
export function isSelfAction(actor: { staffUserId: string; linkedUserId: string | null }, target: string | null | undefined): boolean {
  const t = canonicalUuid(target);
  return t !== null && (t === canonicalUuid(actor.staffUserId) || t === canonicalUuid(actor.linkedUserId));
}

// staff.invite follows explicit delegation (assignable_by), not a permission subset: onboarding invites into roles it
// does not hold itself
export function canInviteRole(actor: StaffActor, targetRole: { slug: string; isSystem: boolean; assignableByRoleIds: readonly string[] }): boolean {
  if (!actor.permissions.includes('staff.invite') || isFixedRole(targetRole)) return false;
  return actor.isSuperAdmin || actor.roles.some((r) => targetRole.assignableByRoleIds.includes(r.id));
}

// existingRole null = create; nextSlug null (with no permissions) = delete. No one edits a role holding more than they do.
// assignableByChanged: the write sets, changes or (by deleting the role) wipes who may invite into it, which only the
// super admin decides
export function canManageRole(
  actor: StaffActor,
  existingRole: Pick<StaffRole, 'slug' | 'isSystem' | 'permissions' | 'invitableRoleIds'> | null,
  nextPermissions: readonly AdminPermission[],
  nextSlug: string | null,
  assignableByChanged = false,
): boolean {
  if (!actor.permissions.includes('roles.manage')) return false;
  if ((existingRole && isFixedRole(existingRole)) || nextSlug === SUPER_ADMIN_ROLE_SLUG) return false;
  if (nextSlug === null && (!existingRole || nextPermissions.length > 0)) return false;
  if (nextSlug !== null && !staffRoleSlugSchema.safeParse(nextSlug).success) return false;
  if (assignableByChanged && !actor.isSuperAdmin) return false;
  if (actor.isSuperAdmin) return true;
  if (existingRole && !(holdsAll(actor, existingRole.permissions) && withinRideScope(actor, existingRole) && withinInviteScope(actor, existingRole))) {
    return false;
  }
  return nextSlug === null || (holdsAll(actor, nextPermissions) && withinRideScope(actor, { slug: nextSlug, permissions: nextPermissions }));
}

export function canAssignRolesToStaff(
  actor: StaffActor,
  targetStaffUserId: string,
  currentTargetRoles: readonly StaffRole[],
  nextTargetRoles: readonly StaffRole[],
): boolean {
  if (!actor.permissions.includes('staff.manage') || isSelfAction(actor, targetStaffUserId)) return false;
  const added = nextTargetRoles.filter((r) => !currentTargetRoles.some((c) => c.id === r.id));
  const removed = currentTargetRoles.filter((r) => !nextTargetRoles.some((n) => n.id === r.id));
  if ([...added, ...removed].some(isFixedRole)) return false;
  if (actor.isSuperAdmin) return true;
  if (currentTargetRoles.some(isFixedRole)) return false;
  return [...currentTargetRoles, ...added].every((r) => holdsAll(actor, r.permissions) && withinRideScope(actor, r) && withinInviteScope(actor, r));
}

// isSuperAdmin fails closed for a target: the flag or the role (either alone still protects the account)
export type StaffAccountTarget = { id: string; isSuperAdmin: boolean; roles: readonly StaffRole[] };

// Disable, enable, linked user, session kills: no one manages an account holding more than they do
export function canManageStaffAccount(actor: StaffActor, target: StaffAccountTarget): boolean {
  if (!actor.permissions.includes('staff.manage') || isSelfAction(actor, target.id)) return false;
  if (actor.isSuperAdmin) return true;
  if (target.isSuperAdmin || target.roles.some(isFixedRole)) return false;
  return target.roles.every((r) => holdsAll(actor, r.permissions) && withinRideScope(actor, r) && withinInviteScope(actor, r));
}

// Disabling the target still leaves an active super admin to run the panel
export function hasOtherActiveSuperAdmin(activeSuperAdminIds: readonly string[], targetId: string): boolean {
  const t = canonicalUuid(targetId);
  return activeSuperAdminIds.some((id) => {
    const c = canonicalUuid(id);
    return c !== null && c !== t;
  });
}

export function requiresWrittenReason(permission: string): boolean {
  return (REASON_REQUIRED_PERMISSIONS as readonly string[]).includes(permission);
}
