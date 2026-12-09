import type { PermissionRequirement } from '../auth/session';
import { strings } from '../strings/strings';

export const navEntries: { to: string; label: string; permission?: PermissionRequirement }[] = [
  { to: '/', label: strings.nav.home },
  { to: '/staff', label: strings.nav.staff, permission: 'staff.view' },
  { to: '/invites', label: strings.invites.title, permission: ['staff.invite', 'staff.view'] },
];
