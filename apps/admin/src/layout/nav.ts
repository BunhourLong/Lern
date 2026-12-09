import type { AdminPermission } from '@lern/contracts';
import { strings } from '../strings/strings';

export const navEntries: { to: string; label: string; permission?: AdminPermission }[] = [
  { to: '/', label: strings.nav.home },
  { to: '/staff', label: strings.nav.staff, permission: 'staff.view' },
];
