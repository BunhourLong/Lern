import { createStaffRoleSchema, deleteStaffRoleSchema, staffRoleDescriptionSchema, staffRoleNameSchema, updateStaffRoleSchema } from './admin-roles.schema';

const ID = '0b6f3c1e-2d4a-4f5b-8c7d-9e0f1a2b3c4d';
const create = { slug: 'night_desk', name: 'Night desk', permissions: ['users.view'], reason: 'new team' };

it('trims names and descriptions within their bounds, without NUL bytes', () => {
  expect(staffRoleNameSchema.parse('  Night ')).toBe('Night');
  for (const bad of ['', '   ', 'x'.repeat(101), 'a\0b']) expect(staffRoleNameSchema.safeParse(bad).success).toBe(false);
  expect(staffRoleDescriptionSchema.parse('  ')).toBe('');
  for (const bad of ['x'.repeat(501), 'a\0b']) expect(staffRoleDescriptionSchema.safeParse(bad).success).toBe(false);
});

it('defaults description and assigners on create, and lowercases assigner ids', () => {
  expect(createStaffRoleSchema.parse(create)).toEqual({ ...create, description: '', assignableByRoleIds: [] });
  const id = ID;
  expect(createStaffRoleSchema.parse({ ...create, assignableByRoleIds: [id.toUpperCase()] }).assignableByRoleIds).toEqual([id]);
});

it('refuses a repeated permission or assigner, in any case spelling', () => {
  const id = ID;
  expect(createStaffRoleSchema.safeParse({ ...create, permissions: ['users.view', 'users.view'] }).success).toBe(false);
  expect(createStaffRoleSchema.safeParse({ ...create, assignableByRoleIds: [id, id.toUpperCase()] }).success).toBe(false);
  expect(updateStaffRoleSchema.safeParse({ permissions: ['users.view', 'users.view'], reason: 'r' }).success).toBe(false);
  expect(updateStaffRoleSchema.safeParse({ assignableByRoleIds: [id, id], reason: 'r' }).success).toBe(false);
});

it('refuses unknown permissions, bad slugs and non-uuid assigners', () => {
  expect(createStaffRoleSchema.safeParse({ ...create, permissions: ['drivers.fly'] }).success).toBe(false);
  expect(createStaffRoleSchema.safeParse({ ...create, slug: 'Bad Slug' }).success).toBe(false);
  expect(createStaffRoleSchema.safeParse({ ...create, assignableByRoleIds: ['nope'] }).success).toBe(false);
});

it('needs a written reason on every write', () => {
  for (const reason of [undefined, '', '   ', 'a\0b', 'x'.repeat(1001)]) {
    expect(createStaffRoleSchema.safeParse({ ...create, reason }).success).toBe(false);
    expect(updateStaffRoleSchema.safeParse({ name: 'x', reason }).success).toBe(false);
    expect(deleteStaffRoleSchema.safeParse({ reason }).success).toBe(false);
  }
  expect(deleteStaffRoleSchema.parse({ reason: ' gone ' })).toEqual({ reason: 'gone' });
});

it('refuses a patch that changes nothing, and keeps an empty set as a change', () => {
  expect(updateStaffRoleSchema.safeParse({ reason: 'r' }).success).toBe(false);
  expect(updateStaffRoleSchema.parse({ permissions: [], reason: 'r' })).toEqual({ permissions: [], reason: 'r' });
  expect(updateStaffRoleSchema.parse({ description: '', reason: 'r' })).toEqual({ description: '', reason: 'r' });
});
