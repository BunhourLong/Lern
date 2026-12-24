import {
  DRIVER_CONNECTIVITY_EVENT,
  type DriverConnectivity,
  type DriverPosition,
  type LocationPoint,
  type LocationResult,
  type Point,
} from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

const ACTIVE = `('driver_assigned', 'driver_arrived', 'in_progress')`;

// lastSeenAt: the row's received_at as ISO-8601 UTC, server clock
const LAST_SEEN = `to_char(l.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Invariant 7: the statement that changes stale_ride_id (CTE `l`: ride_id, rider_id, received_at) also queues
// driver:connectivity to that ride's rider.
const CONNECTIVITY = (stale: boolean) => `outbox AS (
  INSERT INTO outbox_events (topic, recipients, payload)
  SELECT '${DRIVER_CONNECTIVITY_EVENT}', ARRAY[l.rider_id], json_build_object(
    'rideId', l.ride_id, 'stale', ${stale},
    'lastSeenAt', ${LAST_SEEN})::jsonb
  FROM l
)`;

export type NearbyDriver = { driverId: string; distanceM: number; lat: number; lng: number };
// share = the point that moved the stored position forward and the rider who may see it, if any
export type Recorded = LocationResult & { share: (DriverPosition & { riderId: string }) | null };

@Injectable()
export class LocationRepository {
  constructor(private readonly db: DataSource) {}

  // One statement: verification check, future-point filter, newest-point pick, an upsert that only
  // moves forward in recorded_at (invariant 12), trip_points sampling of an in_progress ride from 5 minutes
  // before its in_progress event (the way to the pickup is not the trip; the margin covers a phone clock up to 5 minutes slow),
  // and the rider of the driver's active ride (from driver_assigned until it ends) to share the new position with.
  // No rows back = the caller is not a verified driver.
  async record(driverId: string, points: LocationPoint[]): Promise<Recorded | undefined> {
    const rows = await this.db.query<Recorded[]>(
      `WITH me AS (
         SELECT user_id FROM drivers WHERE user_id = $1 AND verification = 'verified'
       ), pts AS (
         SELECT lat, lng, recorded_at, recorded_at > now() + interval '30 seconds' AS future
         FROM unnest($2::float8[], $3::float8[], $4::timestamptz[]) AS p(lat, lng, recorded_at)
       ), newest AS (
         SELECT lat, lng, recorded_at FROM pts WHERE NOT future ORDER BY recorded_at DESC LIMIT 1
       ), up AS (
         INSERT INTO driver_locations (driver_id, position, recorded_at)
         SELECT me.user_id, ST_SetSRID(ST_MakePoint(newest.lng, newest.lat), 4326)::geography, newest.recorded_at
         FROM me, newest
         ON CONFLICT (driver_id) DO UPDATE
           SET position = EXCLUDED.position, recorded_at = EXCLUDED.recorded_at, received_at = now()
           WHERE driver_locations.recorded_at < EXCLUDED.recorded_at
         RETURNING 1
       ), active AS (
         SELECT rides.id, rides.rider_id FROM rides, me
         WHERE rides.driver_id = me.user_id AND rides.status IN ('driver_assigned', 'driver_arrived', 'in_progress')
       ), trip AS (
         SELECT rides.id, e.created_at FROM rides, me, ride_events e
         WHERE rides.driver_id = me.user_id AND rides.status = 'in_progress'
           AND e.ride_id = rides.id AND e.status = 'in_progress'
       ), sampled AS (
         -- shortcut: a batch that arrives after complete loses its tail; attribute by recorded_at if M5 shows late batches
         -- shortcut: a start that was queued on the phone is stamped on arrival, and a clock can be over 5 minutes slow:
         -- both lose the trip's older points; send the tap time with the step if real trips lose their beginning
         INSERT INTO trip_points (ride_id, position, recorded_at)
         SELECT trip.id, ST_SetSRID(ST_MakePoint(pts.lng, pts.lat), 4326)::geography, pts.recorded_at
         FROM trip, pts WHERE NOT pts.future AND pts.recorded_at >= trip.created_at - interval '5 minutes'
         ORDER BY pts.recorded_at
         ON CONFLICT (ride_id, date_bin('10 seconds', recorded_at, timestamptz '2000-01-01Z')) DO NOTHING
       )
       SELECT (SELECT count(*) FROM pts WHERE future)::int AS dropped,
              (SELECT json_build_object('riderId', active.rider_id, 'rideId', active.id, 'lat', newest.lat,
                        'lng', newest.lng, 'recordedAt', newest.recorded_at)
               FROM active, newest WHERE EXISTS (SELECT 1 FROM up)) AS share
       FROM me`,
      [driverId, points.map((p) => p.lat), points.map((p) => p.lng), points.map((p) => p.recordedAt)],
    );
    return rows[0];
  }

  // recorded_at is unique within a ride (one point per 10 s bucket), so the order is total
  tripPoints(rideId: string, limit: number): Promise<LocationPoint[]> {
    return this.db.query<LocationPoint[]>(
      `SELECT ST_Y(position::geometry) AS lat, ST_X(position::geometry) AS lng,
              to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "recordedAt"
       FROM trip_points WHERE ride_id = $1 ORDER BY recorded_at LIMIT $2`,
      [rideId, limit],
    );
  }

  // Fresh = received in the last 60 s by the server clock (a slow phone clock leaves recorded_at behind).
  // The point is inlined, not a CTE, so ORDER BY <-> can walk the GiST index.
  nearby(p: Point, radiusM: number, limit: number): Promise<NearbyDriver[]> {
    return this.db.query<NearbyDriver[]>(
      `SELECT l.driver_id AS "driverId",
              round(ST_Distance(l.position, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography))::int AS "distanceM",
              ST_Y(l.position::geometry) AS lat, ST_X(l.position::geometry) AS lng
       FROM driver_locations l JOIN drivers d ON d.user_id = l.driver_id
       WHERE ST_DWithin(l.position, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
         AND l.received_at > now() - interval '60 seconds'
         AND d.verification = 'verified'
         AND d.availability = 'available'
       ORDER BY l.position <-> ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
       LIMIT $4`,
      [p.lng, p.lat, radiusM, limit],
    );
  }

  // Presence (PLAN.md M5). stale_ride_id = the ride whose rider was told the driver went silent: the flag
  // belongs to a ride, so a still-silent driver assigned again is announced to the new rider too. Bounded by the
  // drivers on active rides.
  async markStale(staleS: number): Promise<void> {
    await this.db.query(
      `WITH l AS (
         UPDATE driver_locations l SET stale_ride_id = r.id
         FROM rides r
         WHERE r.driver_id = l.driver_id AND r.status IN ${ACTIVE}
           AND l.received_at < now() - make_interval(secs => $1)
           AND l.stale_ride_id IS DISTINCT FROM r.id
         RETURNING r.id AS ride_id, r.rider_id, l.received_at
       ), ${CONNECTIVITY(true)}
       SELECT 1`,
      [staleS],
    );
  }

  // Points resumed: the flag clears, and only the rider who was told, if that ride is still active, hears it
  async markFresh(staleS: number): Promise<void> {
    await this.db.query(
      `WITH cleared AS (
         UPDATE driver_locations l SET stale_ride_id = NULL
         WHERE l.stale_ride_id IS NOT NULL AND l.received_at >= now() - make_interval(secs => $1)
         RETURNING OLD.stale_ride_id AS ride_id, l.received_at
       ), l AS (
         SELECT c.ride_id, r.rider_id, c.received_at FROM cleared c JOIN rides r ON r.id = c.ride_id AND r.status IN ${ACTIVE}
       ), ${CONNECTIVITY(false)}
       SELECT 1`,
      [staleS],
    );
  }

  // stale needs both halves. The age, because after points resume the flag stays until the sweep clears it: stale:
  // true with the new lastSeenAt, which the later stale: false repeats. The flag, because only a silence announced for
  // this ride is sure to get a stale: false; one that ends before the sweep sees it sends nothing.
  async connectivity(m: EntityManager, rideId: string, staleS: number): Promise<DriverConnectivity | null> {
    const [row] = await m.query<DriverConnectivity[]>(
      `SELECT r.id AS "rideId",
              l.received_at < now() - make_interval(secs => $2) AND l.stale_ride_id IS NOT DISTINCT FROM r.id AS stale,
              ${LAST_SEEN} AS "lastSeenAt"
       FROM rides r JOIN driver_locations l ON l.driver_id = r.driver_id
       WHERE r.id = $1 AND r.status IN ${ACTIVE}`,
      [rideId, staleS],
    );
    return row ?? null;
  }

  // Available drivers with no sign of life for timeoutS: neither a point nor an availability move (going online
  // counts, so a driver who never sent a point isn't timed out at once). Longest silent first, bounded.
  async silentAvailable(timeoutS: number, limit: number): Promise<string[]> {
    const rows = await this.db.query<{ id: string }[]>(
      `SELECT d.user_id AS id FROM drivers d
       LEFT JOIN driver_locations l ON l.driver_id = d.user_id
       CROSS JOIN LATERAL (
         SELECT GREATEST(l.received_at, (SELECT max(e.created_at) FROM driver_availability_events e WHERE e.driver_id = d.user_id)) AS seen
       ) s
       WHERE d.availability = 'available' AND s.seen < now() - make_interval(secs => $1)
       ORDER BY s.seen LIMIT $2`,
      [timeoutS, limit],
    );
    return rows.map((r) => r.id);
  }
}
