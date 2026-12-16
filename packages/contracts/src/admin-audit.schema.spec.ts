import { adminAuditLogQuerySchema } from './admin-audit.schema';

const ok = (q: object) => adminAuditLogQuerySchema.safeParse(q).success;

it('defaults limit to 25 and bounds it to 1..100', () => {
  expect(adminAuditLogQuerySchema.parse({})).toEqual({ limit: 25 });
  expect(adminAuditLogQuerySchema.parse({ limit: '100' }).limit).toBe(100);
  for (const limit of ['0', '101', '1.5', 'x']) expect(ok({ limit })).toBe(false);
});

it('accepts every time Postgres stores, and refuses the rest', () => {
  for (const t of ['2030-01-01T00:00:00+14:00', '2030-01-01T00:00:00+15:59', '2030-01-01T00:00:00-15:59', '1999-12-31T23:59:59Z', '0001-01-01T00:00:00Z']) {
    expect([t, ok({ from: t })]).toEqual([t, true]);
  }
  for (const t of ['0000-01-01T00:00:00Z', '2030-01-01T00:00:00+16:00', '2030-01-01T00:00:00-16:00', 'yesterday', '2030-01-01T00:00:00']) {
    expect(ok({ from: t })).toBe(false);
    expect(ok({ to: t })).toBe(false);
  }
});

it('needs from <= to as instants, not as text', () => {
  expect(ok({ from: '2030-01-02T00:00:00Z', to: '2030-01-02T00:00:00Z' })).toBe(true);
  expect(ok({ from: '2030-01-02T00:00:00Z', to: '2030-01-01T00:00:00Z' })).toBe(false);
  expect(ok({ from: '2030-01-02T06:00:00+07:00', to: '2030-01-01T23:30:00Z' })).toBe(true); // later as text only
  expect(ok({ from: '2030-01-01T23:30:00-01:00', to: '2030-01-02T00:00:00Z' })).toBe(false); // earlier as text only
});

it('compares from and to below the millisecond, as Postgres stores microseconds', () => {
  expect(ok({ from: '2030-01-02T00:00:00.000002Z', to: '2030-01-02T00:00:00.000001Z' })).toBe(false);
  expect(ok({ from: '2030-01-02T00:00:00.000001Z', to: '2030-01-02T00:00:00.000002Z' })).toBe(true);
  expect(ok({ from: '2030-01-02T00:00:00.00001Z', to: '2030-01-02T00:00:00.000002Z' })).toBe(false); // 10 µs > 2 µs
  expect(ok({ from: '2030-01-02T00:00:00.5Z', to: '2030-01-02T00:00:00.500000Z' })).toBe(true);
  expect(ok({ from: '2030-01-02T07:00:00.000002+07:00', to: '2030-01-02T00:00:00.000001Z' })).toBe(false);
  expect(ok({ from: '2030-01-01T23:59:59.999999Z', to: '2030-01-02T00:00:00Z' })).toBe(true);
});

it('takes at most microseconds, the precision Postgres keeps', () => {
  for (const t of ['2030-01-02T00:00:00.5Z', '2030-01-02T00:00:00.123Z', '2030-01-02T00:00:00.123456Z', '2030-01-02T00:00:00.123456+07:00']) {
    expect([t, ok({ from: t }), ok({ to: t })]).toEqual([t, true, true]);
  }
  for (const t of ['2030-01-02T00:00:00.1234567Z', `2030-01-02T00:00:00.${'1'.repeat(300)}Z`]) {
    expect([t, ok({ from: t }), ok({ to: t })]).toEqual([t, false, false]);
  }
});

it('takes only base64url text as a cursor', () => {
  expect(ok({ cursor: 'eyJhIjoxfQ' })).toBe(true);
  for (const cursor of ['', 'eyJhIjoxfQ!', 'eyJhIjoxfQ==', 'a b', 'a+b/c']) expect([cursor, ok({ cursor })]).toEqual([cursor, false]);
});

it('refuses blank or NUL text filters, unknown permissions and non-uuid staff ids', () => {
  for (const key of ['targetType', 'targetId', 'action']) {
    for (const bad of ['', '  ', 'a\0b', 'x'.repeat(201)]) expect(ok({ [key]: bad })).toBe(false);
  }
  expect(ok({ permission: 'drivers.fly' })).toBe(false);
  expect(ok({ staffUserId: 'nope' })).toBe(false);
  expect(ok({ cursor: 'x'.repeat(201) })).toBe(false);
});
