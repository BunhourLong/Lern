import {
  ADMIN_PERMISSIONS,
  adminPermissionSchema,
  adminReasonSchema,
  REASON_REQUIRED_PERMISSIONS,
  STARTER_STAFF_ROLE_SLUGS,
  staffRoleSlugSchema,
  SUPER_ADMIN_ROLE_SLUG,
} from './admin-rbac.schema';

it('lists exactly the 29 permissions of the catalogue (docs/admin-panel.md §3)', () => {
  expect(ADMIN_PERMISSIONS).toEqual([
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
  ]);
  expect(new Set(ADMIN_PERMISSIONS).size).toBe(29);
});

it('accepts a known permission and rejects unknown, blank or differently cased ones', () => {
  expect(adminPermissionSchema.parse('drivers.ban')).toBe('drivers.ban');
  for (const bad of ['drivers.delete', '', ' ', 'Drivers.ban', 'drivers.ban ', '*']) {
    expect(adminPermissionSchema.safeParse(bad).success).toBe(false);
  }
});

it('names the fixed super admin role and the six starter roles', () => {
  expect(SUPER_ADMIN_ROLE_SLUG).toBe('super_admin');
  expect(STARTER_STAFF_ROLE_SLUGS).toEqual(['super_admin', 'ops_admin', 'customer_service', 'onboarding', 'finance', 'auditor']);
});

it('takes a role slug of 2–64 lowercase characters starting with a letter', () => {
  const ok = (s: string) => staffRoleSlugSchema.safeParse(s).success;
  expect(ok('ab')).toBe(true);
  expect(ok(`a${'b'.repeat(63)}`)).toBe(true);
  expect(ok('cs_team_2')).toBe(true);
  for (const bad of ['a', `a${'b'.repeat(64)}`, '1abc', '_abc', 'Ops', 'ops-admin', 'ops admin', '']) expect(ok(bad)).toBe(false);
});

it('requires a written reason for ban, ledger adjust, phone reveal and role changes only', () => {
  expect(REASON_REQUIRED_PERMISSIONS).toEqual(['drivers.ban', 'ledger.adjust', 'users.phone.reveal', 'roles.manage']);
});

it('trims a reason and bounds it to 1–1000 characters without a NUL byte', () => {
  expect(adminReasonSchema.parse('  fraud report #12  ')).toBe('fraud report #12');
  expect(adminReasonSchema.safeParse('x'.repeat(1000)).success).toBe(true);
  for (const bad of ['', '   ', '\n\t', '\uFEFF', '\u00A0', 'x'.repeat(1001), 'bad\u0000reason']) {
    expect(adminReasonSchema.safeParse(bad).success).toBe(false);
  }
});
