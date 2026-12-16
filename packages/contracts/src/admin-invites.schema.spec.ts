import {
  acceptStaffInviteSchema,
  adminInviteListQuerySchema,
  createStaffInviteSchema,
  staffInviteCreatedSchema,
  staffInviteItemSchema,
} from './admin-invites.schema';

const ID = '0b6f3c1e-2d4a-4f5b-8c7d-9e0f1a2b3c4d';
const TOKEN = 'A'.repeat(42) + '_';
const AT = '2026-12-08T10:00:00.000Z';
const ITEM = { id: ID, email: 'ops@lern.example', displayName: 'Ops', roleId: ID, invitedBy: ID, status: 'open', expiresAt: AT, acceptedAt: null, revokedAt: null, createdAt: AT };

it('lowercases the email and role id, trims the name, and defaults the lifetime to 72 hours', () => {
  expect(createStaffInviteSchema.parse({ email: ' Ops@Lern.Example ', displayName: ' Ops ', roleId: ID.toUpperCase() })).toEqual({
    email: 'ops@lern.example',
    displayName: 'Ops',
    roleId: ID,
    ttlHours: 72,
  });
});

it('keeps the lifetime to 1–168 whole hours and refuses a blank or NUL name', () => {
  const create = (extra: object) => createStaffInviteSchema.safeParse({ email: 'ops@lern.example', displayName: 'Ops', roleId: ID, ...extra }).success;
  expect([create({ ttlHours: 1 }), create({ ttlHours: 168 })]).toEqual([true, true]);
  for (const ttlHours of [0, 169, 1.5, '24']) expect(create({ ttlHours })).toBe(false);
  for (const displayName of ['', '   ', 'a\0b', 'x'.repeat(201)]) expect(create({ displayName })).toBe(false);
  expect(create({ roleId: 'nope' })).toBe(false);
});

it('accepts only a 43-character base64url token with a policy password', () => {
  expect(acceptStaffInviteSchema.safeParse({ token: TOKEN, password: 'x'.repeat(12) }).success).toBe(true);
  for (const token of [TOKEN.slice(1), `${TOKEN}A`, `${TOKEN.slice(1)}!`, '']) {
    expect(acceptStaffInviteSchema.safeParse({ token, password: 'x'.repeat(12) }).success).toBe(false);
  }
  for (const password of ['x'.repeat(11), 'x'.repeat(129)]) expect(acceptStaffInviteSchema.safeParse({ token: TOKEN, password }).success).toBe(false);
});

it('never carries a token hash in an item, and the token only in the create answer', () => {
  expect(Object.keys(staffInviteItemSchema.parse({ ...ITEM, tokenHash: 'h', token: TOKEN }))).not.toEqual(expect.arrayContaining(['tokenHash']));
  expect(staffInviteItemSchema.parse({ ...ITEM, token: TOKEN })).not.toHaveProperty('token');
  expect(staffInviteCreatedSchema.parse({ ...ITEM, token: TOKEN, tokenHash: 'h' })).toEqual({ ...ITEM, token: TOKEN });
});

it('filters the list by status and pages with an opaque base64url cursor, 25 by default', () => {
  expect(adminInviteListQuerySchema.parse({})).toEqual({ limit: 25 });
  expect(adminInviteListQuerySchema.parse({ status: 'expired', limit: '100' })).toEqual({ status: 'expired', limit: 100 });
  for (const q of [{ status: 'pending' }, { limit: '0' }, { limit: '101' }, { cursor: 'a!b' }]) expect(adminInviteListQuerySchema.safeParse(q).success).toBe(false);
});
