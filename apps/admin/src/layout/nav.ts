import type { PermissionRequirement } from '../auth/session';
import { flagPermissions } from '../ride-flags/api';
import { rolesReadPermissions } from '../roles/api';
import { strings } from '../strings/strings';

export const navEntries: { to: string; label: string; permission?: PermissionRequirement }[] = [
  { to: '/', label: strings.nav.home },
  { to: '/driver-verifications', label: strings.driverVerifications.title, permission: 'drivers.verify' },
  { to: '/drivers', label: strings.drivers.title, permission: 'drivers.view' },
  { to: '/users', label: strings.users.title, permission: 'users.view' },
  { to: '/rides', label: strings.rides.title, permission: 'rides.view' },
  { to: '/ride-flags', label: strings['ride-flags'].title, permission: flagPermissions },
  { to: '/staff', label: strings.nav.staff, permission: 'staff.view' },
  { to: '/invites', label: strings.invites.title, permission: ['staff.invite', 'staff.view'] },
  { to: '/roles', label: strings.roles.list, permission: rolesReadPermissions },
  { to: '/audit', label: strings.audit.title, permission: 'audit.view' },
];
