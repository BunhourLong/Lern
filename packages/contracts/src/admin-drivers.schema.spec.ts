import { adminDriverBalanceSchema, adminDriverRidesPageSchema } from './admin-drivers.schema';

describe('admin driver reads', () => {
  it('takes a debt as a negative riel integer, never a fraction', () => {
    expect(adminDriverBalanceSchema.parse({ balanceMinor: -1500, currency: 'KHR' })).toEqual({ balanceMinor: -1500, currency: 'KHR' });
    expect(adminDriverBalanceSchema.safeParse({ balanceMinor: -1.5, currency: 'KHR' }).success).toBe(false);
  });

  it('drops pickup and dropoff from a ride', () => {
    const item = {
      id: '0b8f3a52-1d0e-4c55-9a43-3f9f0a7d8c11',
      status: 'completed',
      vehicleType: 'moto',
      fare: { amountMinor: 7500, currency: 'KHR' },
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const point = { lat: 11.5, lng: 104.9 };
    const page = adminDriverRidesPageSchema.parse({ current: null, items: [{ ...item, pickup: point, dropoff: point }], nextCursor: null });
    expect(page.items).toEqual([item]);
  });
});
