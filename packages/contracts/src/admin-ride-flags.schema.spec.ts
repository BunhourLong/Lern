import { adminRideFlagListQuerySchema, adminRideFlagSchema, resolveRideFlagSchema } from './admin-ride-flags.schema';

describe('admin ride flags', () => {
  it('drops people, places and a staff id from a flag', () => {
    const flag = {
      id: '7',
      rideId: '0b8f3a52-1d0e-4c55-9a43-3f9f0a7d8c11',
      rideStatus: 'in_progress',
      reason: 'over_cap',
      createdAt: '2026-12-01T00:00:00.000Z',
      resolvedAt: null,
      resolvedByName: null,
      resolutionReason: null,
    };
    expect(adminRideFlagSchema.parse({ ...flag, resolvedBy: flag.rideId, riderId: flag.rideId, pickup: {}, cursorAt: 'x' })).toEqual(flag);
  });

  it('takes a bounded page, a known status and a ride id, and a written reason to resolve', () => {
    expect(adminRideFlagListQuerySchema.parse({})).toEqual({ limit: 25 });
    for (const bad of [{ limit: '101' }, { status: 'closed' }, { rideId: '1' }]) {
      expect(adminRideFlagListQuerySchema.safeParse(bad).success).toBe(false);
    }
    expect(resolveRideFlagSchema.parse({ reason: ' ok ' })).toEqual({ reason: 'ok' });
    expect(resolveRideFlagSchema.safeParse({ reason: ' ' }).success).toBe(false);
  });
});
