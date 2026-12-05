import { ADMIN_PERMISSIONS, type AdminPermission } from '@lern/contracts';
import {
  canAssignRolesToStaff,
  canInviteRole,
  canManageRole,
  canManageStaffAccount,
  canRevealPhone,
  hasOtherActiveSuperAdmin,
  isSelfAction,
  isWithinRideWindow,
  maskPhone,
  requiresWrittenReason,
  rideWindowDaysForStaff,
  type StaffActor,
  type StaffRole,
} from './attribute-rules';

// The starter roles (migration 1795766400000), with made-up ids
const ROLES = {
  super_admin: { id: 'r-sa', slug: 'super_admin', isSystem: true, permissions: [...ADMIN_PERMISSIONS], invitableRoleIds: [] },
  ops_admin: {
    id: 'r-ops',
    invitableRoleIds: [],
    slug: 'ops_admin',
    isSystem: false,
    permissions: [
      'drivers.view', 'drivers.verify', 'drivers.suspend', 'drivers.unsuspend', 'drivers.ban', 'verification.media.view',
      'users.view', 'users.phone.reveal', 'users.force_logout', 'users.note', 'rides.view', 'rides.trip_points.view',
      'rides.flags.resolve', 'disputes.view', 'disputes.resolve', 'live.map.view',
    ],
  },
  customer_service: {
    id: 'r-cs',
    invitableRoleIds: [],
    slug: 'customer_service',
    isSystem: false,
    permissions: ['users.view', 'users.phone.reveal', 'users.note', 'rides.view', 'disputes.view', 'disputes.resolve'],
  },
  onboarding: {
    id: 'r-onb',
    invitableRoleIds: [],
    slug: 'onboarding',
    isSystem: false,
    permissions: ['drivers.view', 'drivers.verify', 'verification.media.view', 'staff.view', 'staff.invite'],
  },
  finance: { id: 'r-fin', slug: 'finance', isSystem: false, invitableRoleIds: [], permissions: ['drivers.view', 'rides.view', 'ratecards.view', 'surge.view', 'ledger.view'] },
} satisfies Record<string, StaffRole>;

const ME = '6f1c2b0e-8a4d-4c1e-9b2a-1d3e5f7a9c0b';
const MY_USER = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const OTHER = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';

function actor(roles: StaffRole[], extra: Partial<StaffActor> = {}): StaffActor {
  return {
    staffUserId: ME,
    linkedUserId: MY_USER,
    isSuperAdmin: roles.some((r) => r.slug === 'super_admin'),
    roles,
    permissions: [...new Set(roles.flatMap((r) => r.permissions))],
    ...extra,
  };
}
const role = (slug: string, permissions: AdminPermission[], invitableRoleIds: string[] = []): StaffRole => ({
  id: `r-${slug}`,
  slug,
  isSystem: false,
  permissions,
  invitableRoleIds,
});
const plus = (base: StaffRole, ...extra: AdminPermission[]): StaffRole => ({ ...base, id: `${base.id}+`, permissions: [...base.permissions, ...extra] });

describe('ride window (customer service sees 90 days)', () => {
  it('limits customer service alone, and with a role that does not grant rides.view, to 90 days', () => {
    expect(rideWindowDaysForStaff(actor([ROLES.customer_service]))).toEqual({ allowed: true, maxAgeDays: 90 });
    expect(rideWindowDaysForStaff(actor([ROLES.customer_service, ROLES.onboarding]))).toEqual({ allowed: true, maxAgeDays: 90 });
  });

  it('lifts the window when another role grants rides.view, and for the super admin', () => {
    expect(rideWindowDaysForStaff(actor([ROLES.customer_service, ROLES.ops_admin]))).toEqual({ allowed: true, maxAgeDays: null });
    expect(rideWindowDaysForStaff(actor([ROLES.finance]))).toEqual({ allowed: true, maxAgeDays: null });
    expect(rideWindowDaysForStaff(actor([ROLES.super_admin]))).toEqual({ allowed: true, maxAgeDays: null });
  });

  it('denies staff with no role that grants rides.view', () => {
    expect(rideWindowDaysForStaff(actor([ROLES.onboarding]))).toEqual({ allowed: false });
    expect(rideWindowDaysForStaff(actor([]))).toEqual({ allowed: false });
  });

  it('includes a ride exactly 90 days old and excludes one a millisecond older; an invalid date is out', () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    const edge = new Date(now.getTime() - 90 * 86_400_000);
    expect(isWithinRideWindow(edge, now, 90)).toBe(true);
    expect(isWithinRideWindow(new Date(edge.getTime() - 1), now, 90)).toBe(false);
    expect(isWithinRideWindow(new Date('2020-01-01T00:00:00Z'), now, null)).toBe(true);
    expect(isWithinRideWindow(new Date('nope'), now, 90)).toBe(false);
    expect(isWithinRideWindow(new Date('nope'), now, null)).toBe(false);
    expect(isWithinRideWindow(edge, new Date('nope'), 90)).toBe(false);
  });
});

describe('phone masking', () => {
  it('masks 8- and 9-digit Cambodian numbers the same way', () => {
    expect(maskPhone('+85512345010')).toBe('+855 12 *** 010');
    expect(maskPhone('+855961234010')).toBe('+855 96 *** 010');
  });

  it('fails closed to *** for anything else', () => {
    for (const bad of ['', '+85501234567', '+8551234567', '+8559612340101', '+66812345678', '012345010', ' +85512345010', '+85512345010\n']) {
      expect(maskPhone(bad)).toBe('***');
    }
  });

  it('reveals only with users.phone.reveal and a written reason, even for the super admin', () => {
    expect(canRevealPhone(actor([ROLES.customer_service]), 'caller asked for a callback')).toBe(true);
    expect(canRevealPhone(actor([ROLES.customer_service]), '   ')).toBe(false);
    expect(canRevealPhone(actor([ROLES.customer_service]), undefined)).toBe(false);
    expect(canRevealPhone(actor([ROLES.finance]), 'curious')).toBe(false);
    expect(canRevealPhone(actor([ROLES.super_admin]), '')).toBe(false);
    expect(canRevealPhone(actor([ROLES.super_admin]), null)).toBe(false);
    expect(canRevealPhone(actor([ROLES.super_admin]), 'dispute #4')).toBe(true);
  });
});

describe('self-action', () => {
  const me = { staffUserId: ME, linkedUserId: MY_USER };

  it('catches the own staff id in every spelling Postgres reads as the same uuid', () => {
    for (const t of [ME, ME.toUpperCase(), `{${ME}}`, ME.replaceAll('-', ''), ` ${ME.toUpperCase()} `, `{${ME.replaceAll('-', '').toUpperCase()}}`]) {
      expect(isSelfAction(me, t)).toBe(true);
    }
  });

  it('catches the own rider/driver account, in any case', () => {
    expect(isSelfAction(me, MY_USER)).toBe(true);
    expect(isSelfAction(me, MY_USER.toUpperCase())).toBe(true);
  });

  it('allows other ids, and staff with no linked account', () => {
    expect(isSelfAction(me, OTHER)).toBe(false);
    expect(isSelfAction({ staffUserId: ME, linkedUserId: null }, OTHER)).toBe(false);
    expect(isSelfAction({ staffUserId: ME, linkedUserId: null }, MY_USER)).toBe(false);
  });

  it('is false for a missing or malformed target (the route then fails on the id itself)', () => {
    for (const t of [null, undefined, '', '   ', 'not-a-uuid', `${ME}0`, '{}']) expect(isSelfAction(me, t)).toBe(false);
  });
});

describe('escalation', () => {
  const onboarder = actor([ROLES.onboarding]);
  const cs = { ...ROLES.customer_service, assignableByRoleIds: [ROLES.onboarding.id] };

  it('lets onboarding invite into a role delegated to it, without holding that role’s permissions', () => {
    expect(canInviteRole(onboarder, cs)).toBe(true);
    expect(canInviteRole(onboarder, { ...cs, assignableByRoleIds: [] })).toBe(false);
    expect(canInviteRole(onboarder, { ...cs, assignableByRoleIds: ['r-other'] })).toBe(false);
    expect(canInviteRole(actor([plus(ROLES.customer_service)]), cs)).toBe(false); // no staff.invite
    // Holds the delegated role id, lacks only staff.invite
    const noInvite = { ...ROLES.onboarding, permissions: ROLES.onboarding.permissions.filter((p) => p !== 'staff.invite') };
    expect(canInviteRole(actor([noInvite]), cs)).toBe(false);
  });

  it('never invites into super_admin, not even the super admin', () => {
    const sa = { ...ROLES.super_admin, assignableByRoleIds: [ROLES.onboarding.id, ROLES.super_admin.id] };
    expect(canInviteRole(onboarder, sa)).toBe(false);
    expect(canInviteRole(actor([ROLES.super_admin]), sa)).toBe(false);
    expect(canInviteRole(onboarder, { ...cs, isSystem: true })).toBe(false);
    expect(canInviteRole(actor([ROLES.super_admin]), cs)).toBe(true);
  });

  it('creates, edits and deletes only roles within the actor’s own permissions', () => {
    const manager = actor([plus(ROLES.customer_service, 'roles.manage')]);
    const small = role('cs_lite', ['users.view']);
    expect(canManageRole(manager, null, ['users.view', 'users.note'], 'cs_lite')).toBe(true); // create
    expect(canManageRole(manager, null, ['users.view', 'drivers.ban'], 'cs_ban')).toBe(false);
    expect(canManageRole(manager, small, ['users.view', 'users.note'], 'cs_lite')).toBe(true); // edit
    expect(canManageRole(manager, small, [], null)).toBe(true); // delete
    expect(canManageRole(manager, ROLES.ops_admin, ['users.view'], 'ops_admin')).toBe(false); // shrinking a higher role
    expect(canManageRole(manager, ROLES.ops_admin, [], null)).toBe(false);
    expect(canManageRole(manager, role('ban_only', ['drivers.ban']), ['users.view'], 'ban_only')).toBe(false); // holds a permission the actor lacks
    expect(canManageRole(actor([ROLES.customer_service]), small, ['users.view'], 'cs_lite')).toBe(false); // no roles.manage
  });

  it('never touches super_admin, not even the super admin', () => {
    expect(canManageRole(actor([ROLES.super_admin]), ROLES.super_admin, [...ADMIN_PERMISSIONS], 'super_admin')).toBe(false);
    expect(canManageRole(actor([ROLES.super_admin]), { ...role('x', []), slug: 'super_admin' }, [], null)).toBe(false);
    expect(canManageRole(actor([ROLES.super_admin]), ROLES.ops_admin, ['ledger.adjust'], 'ops_admin')).toBe(true);
    expect(canManageRole(actor([ROLES.super_admin]), null, ['users.view'], 'super_admin')).toBe(false);
  });

  it('keeps a 90-day customer service manager from making or touching roles that see older rides', () => {
    const cs90 = actor([plus(ROLES.customer_service, 'roles.manage')]);
    const rideReader = role('ride_reader', ['rides.view']);
    expect(canManageRole(cs90, null, ['rides.view'], 'ride_reader')).toBe(false);
    expect(canManageRole(cs90, null, ['users.view', 'users.note'], 'notes_only')).toBe(true);
    expect(canManageRole(cs90, ROLES.customer_service, ROLES.customer_service.permissions, 'customer_service')).toBe(true); // stays windowed
    expect(canManageRole(cs90, null, [], 'super_admin')).toBe(false);
    expect(canManageRole(cs90, rideReader, ['rides.view'], 'ride_reader')).toBe(false);
    expect(canManageRole(cs90, rideReader, [], null)).toBe(false);
    const ops = actor([plus(ROLES.ops_admin, 'roles.manage')]);
    expect(canManageRole(ops, null, ['rides.view'], 'ride_reader')).toBe(true);
    expect(canManageRole(ops, rideReader, ['rides.view', 'users.view'], 'ride_reader')).toBe(true);
    // Renaming the windowed role out of its window is making a new unbounded one
    expect(canManageRole(cs90, ROLES.customer_service, ['rides.view'], 'customer_support')).toBe(false);
  });

  it('takes an explicit, valid slug: null only for a delete', () => {
    const manager = actor([plus(ROLES.customer_service, 'roles.manage')]);
    const small = role('cs_lite', ['users.view']);
    expect(canManageRole(manager, null, [], null)).toBe(false); // create without a slug
    expect(canManageRole(manager, small, ['users.view'], null)).toBe(false); // edit without a slug
    for (const bad of ['', ' ', 'Bad Slug', 'a', '1abc']) expect(canManageRole(manager, null, ['users.view'], bad)).toBe(false);
    expect(canManageRole(manager, small, [], null)).toBe(true); // delete
  });

  it('touches a role carrying invite delegations only with staff.invite and the same delegations', () => {
    const delegator = role('delegator', ['users.view'], ['r-ops']);
    const noInvite = actor([plus(ROLES.customer_service, 'roles.manage')]);
    expect(canManageRole(noInvite, delegator, ['users.view'], 'delegator')).toBe(false);
    expect(canManageRole(noInvite, delegator, [], null)).toBe(false);
    const narrow = actor([{ ...plus(ROLES.customer_service, 'roles.manage', 'staff.invite'), invitableRoleIds: ['r-cs'] }]);
    expect(canManageRole(narrow, delegator, ['users.view', 'staff.invite'], 'delegator')).toBe(false);
    expect(canManageRole(narrow, delegator, [], null)).toBe(false);
    const covering = actor([{ ...plus(ROLES.customer_service, 'roles.manage', 'staff.invite'), invitableRoleIds: ['r-cs', 'r-ops'] }]);
    expect(canManageRole(covering, delegator, ['users.view', 'staff.invite'], 'delegator')).toBe(true);
    expect(canManageRole(covering, delegator, [], null)).toBe(true);
  });

  // Who may invite into a role (its assignableByRoleIds) is the super admin's call: a create naming assigners, an
  // edit changing them, or a delete that would cascade them away
  it('lets only the super admin set, change or wipe who may invite into a role', () => {
    const manager = actor([plus(ROLES.customer_service, 'roles.manage')]);
    const small = role('cs_lite', ['users.view']);
    const sa = actor([ROLES.super_admin]);
    expect(canManageRole(manager, null, ['users.view'], 'cs_lite', true)).toBe(false); // create
    expect(canManageRole(manager, small, ['users.view'], 'cs_lite', true)).toBe(false); // update
    expect(canManageRole(manager, small, [], null, true)).toBe(false); // delete
    expect(canManageRole(manager, small, ['users.view'], 'cs_lite', false)).toBe(true);
    expect(canManageRole(sa, null, ['users.view'], 'cs_lite', true)).toBe(true);
    expect(canManageRole(sa, small, ['users.view'], 'cs_lite', true)).toBe(true);
    expect(canManageRole(sa, small, [], null, true)).toBe(true);
    expect(canManageRole(sa, ROLES.super_admin, [], null, true)).toBe(false);
  });

  it('keeps a 90-day assigner within the window, and only the super admin touches a super admin', () => {
    const cs90 = actor([plus(ROLES.customer_service, 'staff.manage')]);
    const rideReader = role('ride_reader', ['rides.view']);
    expect(canAssignRolesToStaff(cs90, OTHER, [], [ROLES.customer_service])).toBe(true);
    expect(canAssignRolesToStaff(cs90, OTHER, [], [rideReader])).toBe(false);
    expect(canAssignRolesToStaff(cs90, OTHER, [rideReader], [])).toBe(false);
    const everything = actor([role('everything', [...ADMIN_PERMISSIONS])]);
    expect(canAssignRolesToStaff(everything, OTHER, [ROLES.super_admin], [ROLES.super_admin, ROLES.finance])).toBe(false);
  });

  it('assigns roles to other staff only within the actor’s permissions, never system roles, never to self', () => {
    const manager = actor([plus(ROLES.ops_admin, 'staff.manage')]);
    expect(canAssignRolesToStaff(manager, OTHER, [], [ROLES.customer_service])).toBe(true);
    expect(canAssignRolesToStaff(manager, OTHER, [ROLES.customer_service], [])).toBe(true);
    expect(canAssignRolesToStaff(manager, ME, [], [ROLES.customer_service])).toBe(false); // self
    expect(canAssignRolesToStaff(manager, ME.toUpperCase(), [], [ROLES.customer_service])).toBe(false);
    expect(canAssignRolesToStaff(manager, OTHER, [], [ROLES.finance])).toBe(false); // ledger.view not held
    expect(canAssignRolesToStaff(manager, OTHER, [ROLES.finance], [ROLES.finance, ROLES.customer_service])).toBe(false); // higher target
    expect(canAssignRolesToStaff(manager, OTHER, [], [ROLES.super_admin])).toBe(false);
    expect(canAssignRolesToStaff(actor([ROLES.ops_admin]), OTHER, [], [ROLES.customer_service])).toBe(false); // no staff.manage
  });

  it('hands out or touches invite delegations only within the actor’s own, and only with staff.invite', () => {
    const inviteDelegate = role('invite_delegate', ['staff.invite'], ['r-ops']);
    const dormant = role('dormant', ['users.view'], ['r-ops']);
    for (const inviteScope of [['r-cs'], []]) {
      const narrow = actor([{ ...plus(ROLES.ops_admin, 'staff.manage', 'staff.invite'), invitableRoleIds: inviteScope }]);
      expect(canAssignRolesToStaff(narrow, OTHER, [], [inviteDelegate])).toBe(false);
      expect(canAssignRolesToStaff(narrow, OTHER, [], [dormant])).toBe(false); // could combine with the target's own staff.invite
      expect(canAssignRolesToStaff(narrow, OTHER, [dormant], [dormant, ROLES.customer_service])).toBe(false); // target holds more
    }
    // Delegations on the actor's own roles mean nothing without staff.invite
    const latent = actor([plus(ROLES.ops_admin, 'staff.manage'), role('mine', ['users.view'], ['r-ops'])]);
    expect(canAssignRolesToStaff(latent, OTHER, [], [dormant])).toBe(false);
    const covering = actor([{ ...plus(ROLES.ops_admin, 'staff.manage', 'staff.invite'), invitableRoleIds: ['r-cs', 'r-ops'] }]);
    expect(canAssignRolesToStaff(covering, OTHER, [], [inviteDelegate])).toBe(true);
    const split = actor([{ ...plus(ROLES.ops_admin, 'staff.manage', 'staff.invite'), invitableRoleIds: ['r-cs'] }, role('ops_inviter', [], ['r-ops'])]);
    expect(canAssignRolesToStaff(split, OTHER, [], [inviteDelegate])).toBe(true);
    expect(canAssignRolesToStaff(split, OTHER, [dormant], [])).toBe(true);
    expect(canAssignRolesToStaff(actor([ROLES.super_admin]), OTHER, [], [inviteDelegate])).toBe(true);
  });

  it('lets the super admin assign any non-system role but never add or remove super_admin', () => {
    const sa = actor([ROLES.super_admin]);
    expect(canAssignRolesToStaff(sa, OTHER, [], [ROLES.finance, ROLES.ops_admin])).toBe(true);
    expect(canAssignRolesToStaff(sa, OTHER, [], [ROLES.super_admin])).toBe(false);
    expect(canAssignRolesToStaff(sa, OTHER, [ROLES.super_admin], [])).toBe(false);
    expect(canAssignRolesToStaff(sa, OTHER, [ROLES.super_admin], [ROLES.super_admin, ROLES.finance])).toBe(true);
    expect(canAssignRolesToStaff(sa, ME, [], [ROLES.finance])).toBe(false);
  });

  it('asks for a written reason on exactly the four sensitive permissions', () => {
    expect(ADMIN_PERMISSIONS.filter(requiresWrittenReason)).toEqual(['drivers.ban', 'users.phone.reveal', 'ledger.adjust', 'roles.manage']);
  });
});

describe('managing a staff account (disable, enable, linked user, sessions)', () => {
  const target = (roles: StaffRole[], extra: { id?: string; isSuperAdmin?: boolean } = {}) => ({
    id: OTHER,
    isSuperAdmin: roles.some((r) => r.slug === 'super_admin'),
    roles,
    ...extra,
  });

  it('needs staff.manage and never acts on the own account, in any case spelling', () => {
    const manager = actor([plus(ROLES.ops_admin, 'staff.manage')]);
    expect(canManageStaffAccount(manager, target([ROLES.customer_service]))).toBe(true);
    expect(canManageStaffAccount(actor([ROLES.ops_admin]), target([ROLES.customer_service]))).toBe(false);
    for (const id of [ME, ME.toUpperCase(), MY_USER.toUpperCase()]) {
      expect(canManageStaffAccount(manager, target([], { id }))).toBe(false);
      expect(canManageStaffAccount(actor([ROLES.super_admin]), target([], { id }))).toBe(false);
    }
  });

  it('lets the super admin manage anyone else, another super admin included', () => {
    const sa = actor([ROLES.super_admin]);
    expect(canManageStaffAccount(sa, target([ROLES.super_admin]))).toBe(true);
    expect(canManageStaffAccount(sa, target([ROLES.finance, ROLES.ops_admin]))).toBe(true);
  });

  it('keeps everyone else off a super admin: by the flag alone or by the role alone', () => {
    const everything = actor([role('everything', [...ADMIN_PERMISSIONS])]);
    expect(canManageStaffAccount(everything, target([], { isSuperAdmin: true }))).toBe(false);
    expect(canManageStaffAccount(everything, target([ROLES.super_admin], { isSuperAdmin: false }))).toBe(false);
    expect(canManageStaffAccount(everything, target([{ ...role('fixed', []), isSystem: true }]))).toBe(false);
    expect(canManageStaffAccount(everything, target([ROLES.finance]))).toBe(true);
  });

  it('manages only staff whose every role is within the manager’s own permissions', () => {
    const manager = actor([plus(ROLES.ops_admin, 'staff.manage')]);
    expect(canManageStaffAccount(manager, target([]))).toBe(true); // roleless
    expect(canManageStaffAccount(manager, target([ROLES.ops_admin]))).toBe(true); // equal
    expect(canManageStaffAccount(manager, target([ROLES.customer_service, ROLES.ops_admin]))).toBe(true); // subset
    expect(canManageStaffAccount(manager, target([ROLES.finance]))).toBe(false); // ledger.view not held
    expect(canManageStaffAccount(manager, target([ROLES.customer_service, ROLES.finance]))).toBe(false);
  });

  it('keeps a 90-day customer service manager off staff who see older rides', () => {
    const cs90 = actor([plus(ROLES.customer_service, 'staff.manage')]);
    expect(canManageStaffAccount(cs90, target([ROLES.customer_service]))).toBe(true);
    expect(canManageStaffAccount(cs90, target([role('ride_reader', ['rides.view'])]))).toBe(false);
  });

  it('keeps a manager off staff carrying invite delegations the manager cannot use', () => {
    const dormant = role('dormant', ['users.view'], ['r-ops']);
    expect(canManageStaffAccount(actor([plus(ROLES.ops_admin, 'staff.manage')]), target([dormant]))).toBe(false); // no staff.invite
    const narrow = actor([{ ...plus(ROLES.ops_admin, 'staff.manage', 'staff.invite'), invitableRoleIds: ['r-cs'] }]);
    expect(canManageStaffAccount(narrow, target([dormant]))).toBe(false); // r-ops not delegated to the manager
    const covering = actor([{ ...plus(ROLES.ops_admin, 'staff.manage', 'staff.invite'), invitableRoleIds: ['r-ops'] }]);
    expect(canManageStaffAccount(covering, target([dormant]))).toBe(true);
  });
});

describe('the last active super admin', () => {
  const SA2 = '9d2a1c3b-4e5f-4a6b-8c7d-0e1f2a3b4c5d';

  it('is someone other than the target, compared as uuids', () => {
    expect(hasOtherActiveSuperAdmin([ME, SA2], SA2)).toBe(true);
    expect(hasOtherActiveSuperAdmin([ME.toUpperCase(), SA2], SA2.toUpperCase())).toBe(true);
    expect(hasOtherActiveSuperAdmin([SA2], SA2)).toBe(false);
    expect(hasOtherActiveSuperAdmin([SA2.toUpperCase()], SA2)).toBe(false);
    expect(hasOtherActiveSuperAdmin([], SA2)).toBe(false);
    expect(hasOtherActiveSuperAdmin(['nope'], SA2)).toBe(false);
  });
});
