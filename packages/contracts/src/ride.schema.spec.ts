import { activeRidesQuerySchema, activeRidesSchema } from './ride.schema';

const id = '00000000-0000-4000-8000-000000000001';

it('parses a snapshot from before held and connectivity', () => {
  const old = { rider: null, driver: null, offer: null };
  expect(activeRidesSchema.parse(old)).toEqual(old);
});

it('keeps held and connectivity', () => {
  const body = {
    rider: null,
    driver: null,
    offer: null,
    held: { rider: null, driver: null, offer: null },
    connectivity: { rideId: id, stale: true, lastSeenAt: '2026-01-01T00:00:00.000Z' },
  };
  expect(activeRidesSchema.parse(body)).toEqual(body);
});

it('takes each held id at most once, as a uuid', () => {
  expect(activeRidesQuerySchema.parse({})).toEqual({});
  const all = { riderRideId: id, driverRideId: id, offerId: id };
  expect(activeRidesQuerySchema.parse(all)).toEqual(all);
  for (const name of Object.keys(all)) {
    for (const bad of ['', 'nope', [id, id]]) expect(activeRidesQuerySchema.safeParse({ [name]: bad }).success).toBe(false);
  }
});
