import {
  adminStaffListQuerySchema,
  disableStaffSchema,
  optionalStaffReasonSchema,
  replaceStaffRolesSchema,
  staffSessionItemSchema,
  updateStaffLinkedUserSchema,
} from './admin-staff.schema';

const ID = '0b6f3c1e-2d4a-4f5b-8c7d-9e0f1a2b3c4d';
const BAD_REASONS = ['', '   ', 'a\0b', 'x'.repeat(1001)];

it('needs a written reason to disable a staff member or replace their roles', () => {
  for (const reason of [undefined, ...BAD_REASONS]) {
    expect(disableStaffSchema.safeParse({ reason }).success).toBe(false);
    expect(replaceStaffRolesSchema.safeParse({ roleIds: [], reason }).success).toBe(false);
  }
  expect(disableStaffSchema.parse({ reason: ' left ' })).toEqual({ reason: 'left' });
});

it('takes an optional reason on enable, linked-user and revoke-all, but never a blank one', () => {
  expect(optionalStaffReasonSchema.parse({})).toEqual({});
  expect(optionalStaffReasonSchema.parse({ reason: ' back ' })).toEqual({ reason: 'back' });
  expect(updateStaffLinkedUserSchema.parse({ linkedUserId: null })).toEqual({ linkedUserId: null });
  for (const reason of BAD_REASONS) {
    expect(optionalStaffReasonSchema.safeParse({ reason }).success).toBe(false);
    expect(updateStaffLinkedUserSchema.safeParse({ linkedUserId: null, reason }).success).toBe(false);
  }
});

it('lowercases role ids and refuses a repeat in any case spelling, or more than 100', () => {
  expect(replaceStaffRolesSchema.parse({ roleIds: [ID.toUpperCase()], reason: 'r' }).roleIds).toEqual([ID]);
  expect(replaceStaffRolesSchema.safeParse({ roleIds: [ID, ID.toUpperCase()], reason: 'r' }).success).toBe(false);
  expect(replaceStaffRolesSchema.safeParse({ roleIds: ['nope'], reason: 'r' }).success).toBe(false);
  const many = Array.from({ length: 101 }, (_, i) => `0b6f3c1e-2d4a-4f5b-8c7d-${i.toString(16).padStart(12, '0')}`);
  expect(replaceStaffRolesSchema.safeParse({ roleIds: many, reason: 'r' }).success).toBe(false);
});

it('takes a lowercased user id or null as linkedUserId, and requires the field', () => {
  expect(updateStaffLinkedUserSchema.parse({ linkedUserId: ID.toUpperCase() })).toEqual({ linkedUserId: ID });
  expect(updateStaffLinkedUserSchema.safeParse({}).success).toBe(false);
  expect(updateStaffLinkedUserSchema.safeParse({ linkedUserId: 'nope' }).success).toBe(false);
});

it('bounds the list query: limit 1..100 (default 25), a strict base64url cursor, a non-blank search', () => {
  expect(adminStaffListQuerySchema.parse({})).toEqual({ limit: 25 });
  expect(adminStaffListQuerySchema.parse({ limit: '100', roleId: ID.toUpperCase(), search: ' ann ' })).toEqual({
    limit: 100,
    roleId: ID,
    search: 'ann',
  });
  for (const bad of [{ limit: '0' }, { limit: '101' }, { limit: '1.5' }, { cursor: 'ab!c' }, { cursor: '' }, { cursor: 'a'.repeat(201) }]) {
    expect(adminStaffListQuerySchema.safeParse(bad).success).toBe(false);
  }
  for (const search of ['', '   ', 'a\0b', 'x'.repeat(101)]) expect(adminStaffListQuerySchema.safeParse({ search }).success).toBe(false);
  expect(adminStaffListQuerySchema.safeParse({ status: 'gone' }).success).toBe(false);
});

it('never carries a session’s token hash or CSRF token', () => {
  const session = {
    id: ID,
    createdAt: '2026-12-05T00:00:00.000Z',
    lastSeenAt: '2026-12-05T00:00:00.000Z',
    expiresAt: '2026-12-05T08:00:00.000Z',
    createdIp: null,
    userAgent: null,
  };
  expect(staffSessionItemSchema.parse({ ...session, tokenHash: 'h', csrfToken: 'c' })).toEqual(session);
});

it('takes only the internal note from a user force-logout body, never a target or a permission', () => {
  expect(optionalStaffReasonSchema.parse({ reason: '  recovery  ', userId: ID, permission: 'users.force_logout' }))
    .toEqual({ reason: 'recovery' });
});
