import {
  type AdminDriverRatingsPage,
  type AdminRideDetail,
  type AdminRideDispute,
  type AdminRideDisputeListQuery,
  type AdminRideFlag,
  type AdminRideFlagListQuery,
  type CancelReason,
  type DRIVER_RESTRICTED_REASON,
  type CreateRating,
  type Money,
  type Point,
  type Rating,
  type Receipt,
  RIDE_UPDATED_EVENT,
  type Ride,
  type RideAction,
  type RideActor,
  type RideHistoryItem,
  type RideStatus,
  type VehicleType,
} from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

const RIDE = `id, status, version, vehicle_type AS "vehicleType",
  json_build_object('lat', ST_Y(pickup::geometry), 'lng', ST_X(pickup::geometry)) AS pickup,
  json_build_object('lat', ST_Y(dropoff::geometry), 'lng', ST_X(dropoff::geometry)) AS dropoff,
  json_build_object('amountMinor', fare_minor, 'currency', currency) AS fare`;

// Invariant 7: the statement that changes the ride also queues its announcement to both participants,
// carrying the same snapshot REST returns (invariant 8). OutboxService sends it after the caller's kick.
const OUTBOX = `outbox AS (
  INSERT INTO outbox_events (topic, recipients, payload)
  SELECT '${RIDE_UPDATED_EVENT}', array_remove(ARRAY[rider_id, driver_id], NULL), (SELECT to_jsonb(s) FROM (SELECT ${RIDE}) s)
  FROM ride
)`;

// Who may move a ride, checked inside the guarded UPDATE so a non-participant matches no row ($1 = caller,
// NULL for the system)
const MAY_MOVE = {
  rider: 'rider_id = $1',
  driver: 'driver_id = $1',
  admin: 'driver_id = $1', // $1 is the restricted driver, $7 the authenticated staff member
  system: '$1::uuid IS NULL',
  // Only through an accepted offer (matching), which already checked the driver
  accept: 'driver_id IS NULL',
};

export type NewRide = {
  quoteId: string;
  vehicleType: VehicleType;
  pickup: Point;
  dropoff: Point;
  fare: Money;
  commission: { bp: number; minor: number };
};
// driverId never reaches a client: @ZodSerializerDto(RideDto) strips unknown keys, and the outbox payload is the RIDE projection
export type MovedRide = Ride & { driverId: string | null };
export type MatchableRide = { status: RideStatus; riderId: string; vehicleType: VehicleType; pickup: Point; elapsedS: number };

// The ride's side for history: a fixed map, so the column is never taken from input
const HISTORY_SIDE = { rider: 'rider_id', driver: 'driver_id' } as const;
export type RideSide = keyof typeof HISTORY_SIDE;
export type RideHistoryRow = RideHistoryItem & { cursorAt: string };
// Literal lists that match the partial indexes (active: the one-active-per-side uniques), never built from input
const HISTORY_FINISHED = `'completed', 'cancelled', 'no_driver_found'`;
const HISTORY_STATUSES = {
  finished: { rider: HISTORY_FINISHED, driver: HISTORY_FINISHED },
  active: {
    rider: `'searching', 'driver_assigned', 'driver_arrived', 'in_progress'`,
    driver: `'driver_assigned', 'driver_arrived', 'in_progress'`,
  },
} as const;
export type RatingRow = AdminDriverRatingsPage['items'][number] & { rideId: string; cursorAt: string };
// Only what the person got on that side: they may be rated on the other one too. Only completed rides have ratings;
// saying so lets the partial history indexes find the rides.
const received = (side: RideSide) =>
  `FROM ratings t JOIN rides r ON r.id = t.ride_id WHERE r.${HISTORY_SIDE[side]} = $1 AND r.status = 'completed' AND t.to_user = $1`;

// The price lines as the quote stored them (r = rides, q = quotes)
const LINES = `json_build_object(
  'trip', json_build_object('amountMinor', (q.breakdown->>'tripMinor')::bigint, 'currency', r.currency),
  'surge', json_build_object('amountMinor', (q.breakdown->>'surgeMinor')::bigint, 'currency', r.currency),
  'bookingFee', json_build_object('amountMinor', (q.breakdown->>'bookingFeeMinor')::bigint, 'currency', r.currency)
)`;

// The one rule for what of a ride (r) staff may open: $2 the caller's own app user (never a ride they were on), $3 their
// window in days; NULL = none. driver_id is NULL while searching, hence IS DISTINCT FROM behind the $2 check.
const STAFF_SCOPE = `($2::uuid IS NULL OR (r.rider_id <> $2 AND r.driver_id IS DISTINCT FROM $2))
  AND ($3::int IS NULL OR r.created_at >= now() - make_interval(days => $3::int))`;
const STAFF_RIDE = `r.id = $1 AND ${STAFF_SCOPE}`;

// A stuck-trip flag as staff read it (f = ride_flags, r = rides, s = the staff member who resolved it)
const iso = (col: string, fraction = 'MS') => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.${fraction}"Z"')`;
const FLAG = `f.id::text AS id, f.ride_id AS "rideId", r.status AS "rideStatus", f.reason, ${iso('f.created_at')} AS "createdAt",
  ${iso('f.resolved_at')} AS "resolvedAt", s.display_name AS "resolvedByName", f.resolution_reason AS "resolutionReason"`;
const FLAG_FROM = `FROM ride_flags f JOIN rides r ON r.id = f.ride_id LEFT JOIN staff_users s ON s.id = f.resolved_by`;
// Flags and disputes alike; neither rides nor staff_users has a resolved_at
const RESOLUTION_STATUS = { open: 'AND resolved_at IS NULL', resolved: 'AND resolved_at IS NOT NULL' } as const;
export type StaffFlagRow = AdminRideFlag & { cursorAt: string };

// A dispute as staff read it (d = ride_disputes, o and s = who opened and who resolved it)
const DISPUTE = `d.id, d.ride_id AS "rideId", r.status AS "rideStatus", d.description, o.display_name AS "openedByName",
  ${iso('d.created_at')} AS "createdAt", ${iso('d.resolved_at')} AS "resolvedAt", s.display_name AS "resolvedByName",
  d.resolution_reason AS "resolutionReason"`;
const DISPUTE_FROM = `FROM ride_disputes d JOIN rides r ON r.id = d.ride_id
  LEFT JOIN staff_users o ON o.id = d.opened_by LEFT JOIN staff_users s ON s.id = d.resolved_by`;
export type StaffDisputeRow = AdminRideDispute & { cursorAt: string };

@Injectable()
export class RidesRepository {
  constructor(private readonly db: DataSource) {}

  // Throws a unique violation if the quote is already booked or the rider already has an active ride
  async insert(m: EntityManager, riderId: string, ride: NewRide): Promise<Ride> {
    const [row] = await m.query<Ride[]>(
      `WITH ride AS (
         INSERT INTO rides (rider_id, quote_id, vehicle_type, pickup, dropoff, fare_minor, currency, commission_bp, commission_minor)
         VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($4, $5), 4326), ST_SetSRID(ST_MakePoint($6, $7), 4326), $8, $9, $10, $11)
         RETURNING *
       ), event AS (
         INSERT INTO ride_events (ride_id, seq, status, actor, actor_id) SELECT id, version, status, 'rider', $1 FROM ride
       ), ${OUTBOX}
       SELECT ${RIDE} FROM ride`,
      [
        riderId,
        ride.quoteId,
        ride.vehicleType,
        ride.pickup.lng,
        ride.pickup.lat,
        ride.dropoff.lng,
        ride.dropoff.lat,
        ride.fare.amountMinor,
        ride.fare.currency,
        ride.commission.bp,
        ride.commission.minor,
      ],
    );
    return row;
  }

  // Invariant 1: one guarded statement moves the ride, logs the event and queues it in the outbox (on completion it also
  // appends the driver's commission debit, M6.8), or matches nothing (undefined:
  // wrong status, or the caller may not move this ride). Accept also assigns the caller as the driver. Returns the
  // ride's driver alongside the snapshot, for the availability move in the same transaction.
  // Throws a unique violation if that driver already has an active ride. A cancel needs its reason (a CHECK
  // rejects a cancelled ride without one); every other move leaves it NULL, as it already is.
  async transition(
    userId: string | null,
    rideId: string,
    actor: RideActor,
    action: RideAction,
    t: { from: readonly RideStatus[]; to: RideStatus },
    cancelReason: CancelReason | typeof DRIVER_RESTRICTED_REASON | undefined,
    m: EntityManager,
    staffId?: string,
  ): Promise<MovedRide | undefined> {
    const accept = action === 'accept';
    const [row] = await m.query<MovedRide[]>(
      `WITH ride AS (
         UPDATE rides SET status = $4, version = version + 1, cancel_reason = $6${accept ? ', driver_id = $1' : ''}
         WHERE id = $2 AND status = ANY($3) AND ${MAY_MOVE[accept ? 'accept' : actor]}
         RETURNING *
       ), event AS (
         INSERT INTO ride_events (ride_id, seq, status, actor, actor_id, staff_actor_id)
         SELECT id, version, status, $5, CASE WHEN $5 = 'admin' THEN NULL ELSE $1::uuid END, $7 FROM ride
       ), ledger AS (
         INSERT INTO driver_ledger_entries (driver_id, ride_id, kind, amount_minor, currency)
         SELECT driver_id, id, 'commission', -commission_minor, currency FROM ride WHERE status = 'completed'
       ), ${OUTBOX}
       SELECT ${RIDE}, driver_id AS "driverId" FROM ride`,
      [userId, rideId, t.from, t.to, actor, cancelReason ?? null, staffId ?? null],
    );
    return row;
  }

  // Ownership lives in the WHERE: anyone but the ride's rider or assigned driver gets undefined
  async findForParticipant(rideId: string, userId: string): Promise<Ride | undefined> {
    const [row] = await this.db.query<Ride[]>(
      `SELECT ${RIDE} FROM rides WHERE id = $1 AND (rider_id = $2 OR driver_id = $2)`,
      [rideId, userId],
    );
    return row;
  }

  // One statement, matching nothing unless the caller is the ride's rider or driver, it completed within 7 days (by the
  // completed event's time, on the DB clock) and this side hasn't rated it yet. The rated side is the other participant.
  async insertRating(m: EntityManager, userId: string, rideId: string, body: CreateRating): Promise<Rating | undefined> {
    const [row] = await m.query<Rating[]>(
      `INSERT INTO ratings (ride_id, from_user, to_user, stars, comment)
       SELECT r.id, $2, CASE WHEN r.rider_id = $2 THEN r.driver_id ELSE r.rider_id END, $3, $4
       FROM rides r
       WHERE r.id = $1 AND $2 IN (r.rider_id, r.driver_id) AND r.status = 'completed'
         AND EXISTS (SELECT 1 FROM ride_events e WHERE e.ride_id = r.id AND e.status = 'completed' AND e.created_at > now() - interval '7 days')
       ON CONFLICT (ride_id, from_user) DO NOTHING
       RETURNING ride_id AS "rideId", stars, comment`,
      [rideId, userId, body.stars, body.comment ?? null],
    );
    return row;
  }

  async hasRating(rideId: string, userId: string): Promise<boolean> {
    const rows = await this.db.query<unknown[]>('SELECT 1 FROM ratings WHERE ride_id = $1 AND from_user = $2', [rideId, userId]);
    return rows.length > 0;
  }

  // Only the stored snapshots (quote breakdown, ride commission), never a rate card: a receipt never changes after completion.
  // The WHERE decides ownership and status, so anyone else or an unfinished ride matches nothing.
  async receipt(rideId: string, userId: string): Promise<Receipt | undefined> {
    const [row] = await this.db.query<Receipt[]>(
      `SELECT r.id AS "rideId", r.vehicle_type AS "vehicleType",
         json_build_object('lat', ST_Y(r.pickup::geometry), 'lng', ST_X(r.pickup::geometry)) AS pickup,
         json_build_object('lat', ST_Y(r.dropoff::geometry), 'lng', ST_X(r.dropoff::geometry)) AS dropoff,
         to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt",
         q.distance_m AS "distanceM", q.duration_s AS "durationS", q.surge_bp AS "surgeBp",
         ${LINES} AS lines,
         json_build_object('amountMinor', r.fare_minor, 'currency', r.currency) AS total,
         CASE WHEN r.driver_id = $2 THEN json_build_object(
           'commission', json_build_object('amountMinor', r.commission_minor, 'currency', r.currency),
           'earnings', json_build_object('amountMinor', r.fare_minor - r.commission_minor, 'currency', r.currency)
         ) END AS driver
       FROM rides r
       JOIN quotes q ON q.id = r.quote_id
       JOIN ride_events e ON e.ride_id = r.id AND e.status = 'completed'
       WHERE r.id = $1 AND $2 IN (r.rider_id, r.driver_id) AND r.status = 'completed'`,
      [rideId, userId],
    );
    return row;
  }

  // Staff detail: one statement, so status and timeline agree. A ride has one event per version, so the list is small.
  async staffDetail(rideId: string, ownUserId: string | null, maxAgeDays: number | null): Promise<AdminRideDetail | undefined> {
    const [row] = await this.db.query<AdminRideDetail[]>(
      `SELECT r.id, r.status, r.vehicle_type AS "vehicleType",
         json_build_object('amountMinor', r.fare_minor, 'currency', r.currency) AS fare,
         to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
         q.distance_m AS "distanceM", q.duration_s AS "durationS", q.surge_bp AS "surgeBp",
         ${LINES} AS lines,
         r.rider_id AS "riderId", r.driver_id AS "driverId", r.cancel_reason AS "cancelReason",
         (SELECT coalesce(json_agg(json_build_object(
              'seq', e.seq, 'status', e.status, 'actor', e.actor,
              'at', to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY e.seq), '[]')
            FROM ride_events e WHERE e.ride_id = r.id) AS timeline
       FROM rides r JOIN quotes q ON q.id = r.quote_id
       WHERE ${STAFF_RIDE}`,
      [rideId, ownUserId, maxAgeDays],
    );
    return row;
  }

  async staffPlaces(rideId: string, ownUserId: string | null, maxAgeDays: number | null): Promise<Pick<Ride, 'pickup' | 'dropoff'> | undefined> {
    const [row] = await this.db.query<Pick<Ride, 'pickup' | 'dropoff'>[]>(
      `SELECT json_build_object('lat', ST_Y(r.pickup::geometry), 'lng', ST_X(r.pickup::geometry)) AS pickup,
         json_build_object('lat', ST_Y(r.dropoff::geometry), 'lng', ST_X(r.dropoff::geometry)) AS dropoff
       FROM rides r WHERE ${STAFF_RIDE}`,
      [rideId, ownUserId, maxAgeDays],
    );
    return row;
  }

  // Flags of rides the caller may open, newest first
  staffFlags(
    { rideId, status }: Pick<AdminRideFlagListQuery, 'rideId' | 'status'>,
    ownUserId: string | null,
    maxAgeDays: number | null,
    after: { at: string; id: string } | null,
    limit: number,
  ): Promise<StaffFlagRow[]> {
    return this.db.query<StaffFlagRow[]>(
      `SELECT ${FLAG}, ${iso('f.created_at', 'US')} AS "cursorAt" ${FLAG_FROM}
       WHERE ($1::uuid IS NULL OR f.ride_id = $1) AND ${STAFF_SCOPE} ${status ? RESOLUTION_STATUS[status] : ''}
         AND ($4::timestamptz IS NULL OR (f.created_at, f.id) < ($4::timestamptz, $5::bigint))
       ORDER BY f.created_at DESC, f.id DESC
       LIMIT $6`,
      [rideId ?? null, ownUserId, maxAgeDays, after?.at ?? null, after?.id ?? null, limit],
    );
  }

  async staffFlag(flagId: string, ownUserId: string | null, maxAgeDays: number | null, m = this.db.manager): Promise<AdminRideFlag | undefined> {
    const [row] = await m.query<AdminRideFlag[]>(`SELECT ${FLAG} ${FLAG_FROM} WHERE f.id = $1 AND ${STAFF_SCOPE}`, [flagId, ownUserId, maxAgeDays]);
    return row;
  }

  // Disputes of rides the caller may open, newest first
  staffDisputes(
    { rideId, status }: Pick<AdminRideDisputeListQuery, 'rideId' | 'status'>,
    ownUserId: string | null,
    maxAgeDays: number | null,
    after: { at: string; id: string } | null,
    limit: number,
  ): Promise<StaffDisputeRow[]> {
    return this.db.query<StaffDisputeRow[]>(
      `SELECT ${DISPUTE}, ${iso('d.created_at', 'US')} AS "cursorAt" ${DISPUTE_FROM}
       WHERE ($1::uuid IS NULL OR d.ride_id = $1) AND ${STAFF_SCOPE} ${status ? RESOLUTION_STATUS[status] : ''}
         AND ($4::timestamptz IS NULL OR (d.created_at, d.id) < ($4::timestamptz, $5::uuid))
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT $6`,
      [rideId ?? null, ownUserId, maxAgeDays, after?.at ?? null, after?.id ?? null, limit],
    );
  }

  async staffDispute(disputeId: string, ownUserId: string | null, maxAgeDays: number | null, m = this.db.manager): Promise<AdminRideDispute | undefined> {
    const [row] = await m.query<AdminRideDispute[]>(`SELECT ${DISPUTE} ${DISPUTE_FROM} WHERE d.id = $1 AND ${STAFF_SCOPE}`, [
      disputeId,
      ownUserId,
      maxAgeDays,
    ]);
    return row;
  }

  // Guarded: inserts nothing for a ride the caller may not open. The new dispute's id, else undefined.
  async openStaffDispute(
    m: EntityManager,
    rideId: string,
    staffId: string,
    description: string,
    ownUserId: string | null,
    maxAgeDays: number | null,
  ): Promise<string | undefined> {
    const [row] = await m.query<{ id: string }[]>(
      `INSERT INTO ride_disputes (ride_id, opened_by, description)
       SELECT r.id, $4::uuid, $5 FROM rides r WHERE ${STAFF_RIDE}
       RETURNING id`,
      [rideId, ownUserId, maxAgeDays, staffId, description],
    );
    return row?.id;
  }

  // Guarded: only an open flag or dispute of a ride the caller may open. The ride itself is not touched.
  async resolveStaffRecord(
    m: EntityManager,
    table: 'ride_flags' | 'ride_disputes',
    id: string,
    staffId: string,
    reason: string,
    ownUserId: string | null,
    maxAgeDays: number | null,
  ): Promise<boolean> {
    const [, count] = await m.query<[unknown[], number]>(
      `UPDATE ${table} t SET resolved_at = now(), resolved_by = $4, resolution_reason = $5
       FROM rides r
       WHERE t.id = $1 AND t.resolved_at IS NULL AND r.id = t.ride_id AND ${STAFF_SCOPE}`,
      [id, ownUserId, maxAgeDays, staffId, reason],
    );
    return count === 1;
  }

  // Rides of one side, newest first. The row comparison picks up after the cursor (null: the first page), and
  // matches the partial history indexes. cursorAt keeps microseconds (a JS Date would skip or repeat rows).
  // maxAgeDays hides older rides (staff with a window), by the DB clock.
  async history(
    userId: string,
    side: RideSide,
    after: { at: string; id: string } | null,
    limit: number,
    maxAgeDays: number | null = null,
    which: keyof typeof HISTORY_STATUSES = 'finished',
  ): Promise<RideHistoryRow[]> {
    const params = [userId, after?.at ?? null, after?.id ?? null, limit];
    return this.db.query<RideHistoryRow[]>(
      `SELECT ${RIDE},
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM rides
       WHERE ${HISTORY_SIDE[side]} = $1 AND status IN (${HISTORY_STATUSES[which][side]})
         AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
         ${maxAgeDays === null ? '' : 'AND created_at >= now() - make_interval(days => $5::int)'}
       ORDER BY created_at DESC, id DESC
       LIMIT $4`,
      maxAgeDays === null ? params : [...params, maxAgeDays],
    );
  }

  async ratingSummary(userId: string, side: RideSide): Promise<Pick<AdminDriverRatingsPage, 'count' | 'average'>> {
    const [row] = await this.db.query<Pick<AdminDriverRatingsPage, 'count' | 'average'>[]>(
      `SELECT count(*)::int AS count, round(avg(t.stars), 2)::float8 AS average ${received(side)}`,
      [userId],
    );
    return row;
  }

  // shortcut: sorts all of one person's ratings on that side; add an index past ~50k.
  ratings(userId: string, side: RideSide, after: { at: string; id: string } | null, limit: number): Promise<RatingRow[]> {
    return this.db.query<RatingRow[]>(
      `SELECT t.ride_id AS "rideId", t.stars, t.comment,
         to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
         to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       ${received(side)} AND ($2::timestamptz IS NULL OR (t.created_at, t.ride_id) < ($2::timestamptz, $3::uuid))
       ORDER BY t.created_at DESC, t.ride_id DESC
       LIMIT $4`,
      [userId, after?.at ?? null, after?.id ?? null, limit],
    );
  }

  // The caller's ride on one side that hasn't ended; the partial uniques allow at most one per side
  async findActive(m: EntityManager, userId: string, side: 'rider_id' | 'driver_id'): Promise<Ride | undefined> {
    const [row] = await m.query<Ride[]>(
      `SELECT ${RIDE} FROM rides
       WHERE ${side} = $1 AND status IN ('searching', 'driver_assigned', 'driver_arrived', 'in_progress')`,
      [userId],
    );
    return row;
  }

  // In any state, for the caller's side only: the other side reads as not found
  async findOnSide(m: EntityManager, rideId: string, userId: string, side: 'rider_id' | 'driver_id'): Promise<Ride | undefined> {
    const [row] = await m.query<Ride[]>(`SELECT ${RIDE} FROM rides WHERE id = $1 AND ${side} = $2`, [rideId, userId]);
    return row;
  }

  // Locked until the caller's tx ends, so matching runs one sync per ride at a time; elapsed by the DB clock
  async lockForMatching(m: EntityManager, rideId: string): Promise<MatchableRide | undefined> {
    const [row] = await m.query<MatchableRide[]>(
      `SELECT status, rider_id AS "riderId", vehicle_type AS "vehicleType",
              json_build_object('lat', ST_Y(pickup::geometry), 'lng', ST_X(pickup::geometry)) AS pickup,
              extract(epoch FROM now() - created_at)::float AS "elapsedS"
       FROM rides WHERE id = $1 FOR UPDATE`,
      [rideId],
    );
    return row;
  }

  // Stuck trips (PLAN.md M5): opens a flag for each in_progress ride whose driver sent no point for gapS (the trip
  // start counts as a sign of life) or that has been in progress for capS. Flag only: the ride is not touched.
  // Rides with an open flag for that reason, or one resolved less than that reason's wait ago (the clock starts again),
  // are left out before the LIMIT, so they never crowd out new ones; ON CONFLICT covers two reconcilers racing.
  // Returns the reasons of the flags opened.
  async flagStuck(gapS: number, capS: number, limit: number): Promise<string[]> {
    const rows = await this.db.query<{ reason: string }[]>(
      `WITH trip AS (
         SELECT r.id, l.received_at,
                (SELECT max(e.created_at) FROM ride_events e WHERE e.ride_id = r.id AND e.status = 'in_progress') AS started_at
         FROM rides r LEFT JOIN driver_locations l ON l.driver_id = r.driver_id
         WHERE r.status = 'in_progress'
       ), due AS (
         SELECT id, 'no_heartbeat' AS reason, make_interval(secs => $1) AS wait
         FROM trip WHERE GREATEST(received_at, started_at) < now() - make_interval(secs => $1)
         UNION ALL
         SELECT id, 'over_cap', make_interval(secs => $2) FROM trip WHERE started_at < now() - make_interval(secs => $2)
       )
       INSERT INTO ride_flags (ride_id, reason)
       SELECT id, reason FROM due
       WHERE NOT EXISTS (SELECT 1 FROM ride_flags f WHERE f.ride_id = due.id AND f.reason = due.reason
                           AND (f.resolved_at IS NULL OR f.resolved_at > now() - due.wait))
       LIMIT $3
       ON CONFLICT (ride_id, reason) WHERE resolved_at IS NULL DO NOTHING
       RETURNING reason`,
      [gapS, capS, limit],
    );
    return rows.map((r) => r.reason);
  }
}
