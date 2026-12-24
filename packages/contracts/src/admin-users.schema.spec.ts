import { adminUserDetailSchema, createUserNoteSchema, revealUserPhoneSchema } from './admin-users.schema';

describe('admin users', () => {
  it('drops a phone and a device token from a user', () => {
    const user = {
      userId: '0b8f3a52-1d0e-4c55-9a43-3f9f0a7d8c11',
      maskedPhone: '+855 12 *** 678',
      roles: ['rider'],
      createdAt: '2026-12-01T00:00:00.000Z',
      devices: [{ platform: 'ios', locale: 'km', updatedAt: '2026-12-01T00:00:00.000Z' }],
    };
    const parsed = adminUserDetailSchema.parse({ ...user, phone: '+85512345678', devices: [{ ...user.devices[0], token: 't' }] });
    expect(parsed).toEqual(user);
  });

  it('needs a non-blank, bounded note and reason, stored trimmed', () => {
    expect(createUserNoteSchema.parse({ body: '  called  ' })).toEqual({ body: 'called' });
    for (const text of ['', '  ', 'x'.repeat(1001), 'a\0b']) {
      expect(createUserNoteSchema.safeParse({ body: text }).success).toBe(false);
      expect(revealUserPhoneSchema.safeParse({ reason: text }).success).toBe(false);
    }
  });
});
