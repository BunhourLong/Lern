import {
  adminRideDisputeListQuerySchema,
  adminRideDisputeSchema,
  openRideDisputeSchema,
  resolveRideDisputeSchema,
} from './admin-ride-disputes.schema';

describe('admin ride disputes', () => {
  const rideId = '0b8f3a52-1d0e-4c55-9a43-3f9f0a7d8c11';

  it('drops people, places and a staff id from a dispute', () => {
    const dispute = {
      id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      rideId,
      rideStatus: 'completed',
      description: 'fare was wrong',
      openedByName: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      resolvedAt: null,
      resolvedByName: null,
      resolutionReason: null,
    };
    expect(adminRideDisputeSchema.parse({ ...dispute, openedBy: rideId, riderId: rideId, pickup: {}, cursorAt: 'x' })).toEqual(dispute);
  });

  it('takes a bounded page, a ride and a written description to open, and a written reason to resolve', () => {
    expect(adminRideDisputeListQuerySchema.parse({})).toEqual({ limit: 25 });
    for (const bad of [{ limit: '101' }, { status: 'closed' }, { rideId: '1' }]) {
      expect(adminRideDisputeListQuerySchema.safeParse(bad).success).toBe(false);
    }
    expect(openRideDisputeSchema.parse({ rideId, description: ' ok ' })).toEqual({ rideId, description: 'ok' });
    for (const bad of [{ rideId }, { description: 'x' }, { rideId: '1', description: 'x' }, { rideId, description: ' ' }]) {
      expect(openRideDisputeSchema.safeParse(bad).success).toBe(false);
    }
    expect(resolveRideDisputeSchema.parse({ reason: ' ok ' })).toEqual({ reason: 'ok' });
    expect(resolveRideDisputeSchema.safeParse({ reason: ' ' }).success).toBe(false);
  });
});
