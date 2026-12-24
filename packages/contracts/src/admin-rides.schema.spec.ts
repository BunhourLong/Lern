import { adminRideDetailSchema } from './admin-rides.schema';

describe('admin ride reads', () => {
  it('drops places, commission and a staff id from a ride', () => {
    const money = { amountMinor: 7500, currency: 'KHR' };
    const event = { seq: 1, status: 'cancelled', actor: 'admin', at: '2026-12-01T00:00:00.000Z' };
    const ride = {
      id: '0b8f3a52-1d0e-4c55-9a43-3f9f0a7d8c11',
      status: 'cancelled',
      vehicleType: 'moto',
      fare: money,
      createdAt: '2026-12-01T00:00:00.000Z',
      distanceM: 2000,
      durationS: 400,
      surgeBp: 12500,
      lines: { trip: money, surge: money, bookingFee: money },
      riderId: '0b8f3a52-1d0e-4c55-9a43-3f9f0a7d8c12',
      driverId: null,
      cancelReason: 'driver_restricted',
      timeline: [event],
    };
    const point = { lat: 11.5, lng: 104.9 };
    const staffId = '0b8f3a52-1d0e-4c55-9a43-3f9f0a7d8c13';
    expect(
      adminRideDetailSchema.parse({
        ...ride,
        pickup: point,
        dropoff: point,
        commission: money,
        staffActorId: staffId,
        timeline: [{ ...event, staffActorId: staffId }],
      }),
    ).toEqual(ride);
  });
});
