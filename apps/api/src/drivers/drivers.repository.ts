import {
  type ApplyDriver,
  type DriverAvailability,
  type DriverAvailabilityAction,
  type DriverProfile,
  type DriverVerification,
  type DriverVerificationAttempt,
  DRIVER_UPDATED_EVENT,
  type Earnings,
  type EarningsQuery,
  type KycProviderName,
  type LivenessPrompt,
  driverTransition,
} from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

const PROFILE = 'vehicle_type AS "vehicleType", plate, verification, availability';
// What the driver owes in KHR (negative = owes). KHR only: cents never add to riel.
const KHR_BALANCE = `(SELECT coalesce(sum(amount_minor), 0) FROM driver_ledger_entries WHERE driver_id = $1 AND currency = 'KHR')`;
// A driver's KHR earnings per Phnom Penh day or ISO week. Dates become local midnights before truncating ($2 is the
// Zod enum 'day' | 'week'), so the bounds and buckets don't follow the session time zone. Money stays bigint in SQL;
// json_build_object puts the sums on the wire as JSON numbers.
// shortcut: scans all of a driver's entries via the (driver_id) index; add (driver_id, created_at) past ~50k entries.
const EARNINGS = `
  WITH b AS (
    SELECT date_trunc($2::text, $3::date::timestamp) AT TIME ZONE 'Asia/Phnom_Penh' AS lo,
           (date_trunc($2::text, $4::date::timestamp) + ('1 ' || $2::text)::interval) AT TIME ZONE 'Asia/Phnom_Penh' AS hi
  )
  SELECT to_char(date_trunc($2::text, e.created_at AT TIME ZONE 'Asia/Phnom_Penh'), 'YYYY-MM-DD') AS start,
         count(*)::int AS rides,
         json_build_object('amountMinor', sum(r.fare_minor), 'currency', 'KHR') AS fare,
         json_build_object('amountMinor', -sum(e.amount_minor), 'currency', 'KHR') AS commission,
         json_build_object('amountMinor', sum(r.fare_minor) + sum(e.amount_minor), 'currency', 'KHR') AS earnings
  FROM driver_ledger_entries e JOIN rides r ON r.id = e.ride_id, b
  WHERE e.driver_id = $1 AND e.kind = 'commission' AND e.currency = 'KHR' AND e.created_at >= b.lo AND e.created_at < b.hi
  GROUP BY 1 ORDER BY 1`;

const iso = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
// What the driver sees of an attempt: never decided_by, decision_summary or licence_qr_text. A capture past its window
// reads expired before anything writes it.
const ATTEMPT = `id, provider,
  CASE WHEN status = 'pending_capture' AND expires_at <= now() THEN 'expired' ELSE status END AS status,
  liveness_prompt AS "livenessPrompt", ${iso('expires_at')} AS "expiresAt", decision_reason AS "decisionReason",
  ${iso('created_at')} AS "createdAt"`;

@Injectable()
export class DriversRepository {
  constructor(private readonly db: DataSource) {}

  // undefined when the user already has a profile (primary key), so parallel applications create one row
  async insert(tx: EntityManager, userId: string, input: ApplyDriver): Promise<DriverProfile | undefined> {
    const [row] = await tx.query<DriverProfile[]>(
      `INSERT INTO drivers (user_id, vehicle_type, plate) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO NOTHING
       RETURNING ${PROFILE}`,
      [userId, input.vehicleType, input.plate],
    );
    return row;
  }

  async find(userId: string): Promise<DriverProfile | undefined> {
    const [row] = await this.db.query<DriverProfile[]>(`SELECT ${PROFILE} FROM drivers WHERE user_id = $1`, [userId]);
    return row;
  }

  async verification(userId: string): Promise<DriverVerification | undefined> {
    const [row] = await this.db.query<{ verification: DriverVerification }[]>(
      'SELECT verification FROM drivers WHERE user_id = $1',
      [userId],
    );
    return row?.verification;
  }

  // One guarded move of the availability machine, logged in the same statement; false = the driver isn't in
  // the move's `from` state, or (with limitMinor) owes more than it. The debt guard sits in the UPDATE's own snapshot,
  // so a ride end committing its debit and debt_stop together is seen whole or not at all.
  async move(m: EntityManager, driverId: string, action: DriverAvailabilityAction, limitMinor?: number): Promise<boolean> {
    const { from, to } = driverTransition(action);
    const debt = limitMinor === undefined ? '' : ` AND ${KHR_BALANCE} >= -$5::bigint`;
    const rows = await m.query<unknown[]>(
      `WITH moved AS (
         UPDATE drivers SET availability = $3 WHERE user_id = $1 AND availability = $2${debt} RETURNING user_id
       )
       INSERT INTO driver_availability_events (driver_id, action, from_state, to_state)
       SELECT user_id, $4, $2, $3 FROM moved
       RETURNING id`,
      limitMinor === undefined ? [driverId, from, to, action] : [driverId, from, to, action, limitMinor],
    );
    return rows.length === 1;
  }

  // SUM over bigint is numeric (a string in node-pg), so the comparison stays in SQL.
  // Inside a ride's transaction pass its manager: another connection can't see the debit that ride just wrote.
  async withinDebtLimit(driverId: string, limitMinor: number, m: EntityManager = this.db.manager): Promise<boolean> {
    const [{ ok }] = await m.query<{ ok: boolean }[]>(`SELECT ${KHR_BALANCE} >= -$2::bigint AS ok`, [driverId, limitMinor]);
    return ok;
  }

  earnings(driverId: string, q: EarningsQuery): Promise<Earnings['buckets']> {
    return this.db.query(EARNINGS, [driverId, q.by, q.from, q.to]);
  }

  // Lock order for verification writes: this drivers row first, then driver_verifications
  async lockVerification(tx: EntityManager, userId: string): Promise<DriverVerification | undefined> {
    const [row] = await tx.query<{ verification: DriverVerification }[]>(
      'SELECT verification FROM drivers WHERE user_id = $1 FOR UPDATE',
      [userId],
    );
    return row?.verification;
  }

  // Lazy expiry; a submitted attempt waits for its decision and never expires
  async expireCaptures(tx: EntityManager, driverId: string): Promise<void> {
    await tx.query(
      `UPDATE driver_verifications SET status = 'expired', updated_at = now()
       WHERE driver_id = $1 AND status = 'pending_capture' AND expires_at <= now()`,
      [driverId],
    );
  }

  async openAttempt(m: EntityManager, driverId: string): Promise<DriverVerificationAttempt | undefined> {
    const [row] = await m.query<DriverVerificationAttempt[]>(
      `SELECT ${ATTEMPT} FROM driver_verifications WHERE driver_id = $1 AND status IN ('pending_capture', 'submitted')`,
      [driverId],
    );
    return row;
  }

  async attemptsInLastDay(tx: EntityManager, driverId: string): Promise<number> {
    const [{ n }] = await tx.query<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM driver_verifications WHERE driver_id = $1 AND created_at > now() - interval '24 hours'`,
      [driverId],
    );
    return n;
  }

  async insertAttempt(
    tx: EntityManager,
    driverId: string,
    provider: KycProviderName,
    livenessPrompt: LivenessPrompt | null,
    status: 'pending_capture' | 'approved',
  ): Promise<DriverVerificationAttempt> {
    // An approved attempt (dev provider) is decided by the system: decided_at set, decided_by null
    const [row] = await tx.query<DriverVerificationAttempt[]>(
      `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, decided_at, expires_at)
       VALUES ($1, $2, $4::text, $3, CASE WHEN $4::text = 'approved' THEN now() END, now() + interval '30 minutes')
       RETURNING ${ATTEMPT}`,
      [driverId, provider, livenessPrompt, status],
    );
    return row;
  }

  // Called with the drivers row already locked (lockVerification). Invariant 7: the approval queues its nudge in the
  // same transaction; the payload is empty because the client re-reads GET /drivers/me.
  async approve(tx: EntityManager, userId: string): Promise<void> {
    const [, approved] = await tx.query<[unknown, number]>(
      `UPDATE drivers SET verification = 'verified' WHERE user_id = $1 AND verification = 'pending'`,
      [userId],
    );
    // Defence in depth: the lock already made this caller the only one to see 'pending'
    if (approved !== 1) throw new Error(`driver ${userId} was not pending at approval`);
    await tx.query(`INSERT INTO outbox_events (topic, recipients, payload) VALUES ($1, ARRAY[$2]::uuid[], '{}')`, [
      DRIVER_UPDATED_EVENT,
      userId,
    ]);
  }

  async latestAttempt(driverId: string): Promise<DriverVerificationAttempt | undefined> {
    const [row] = await this.db.query<DriverVerificationAttempt[]>(
      `SELECT ${ATTEMPT} FROM driver_verifications WHERE driver_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [driverId],
    );
    return row;
  }

  async state(userId: string): Promise<{ verification: DriverVerification; availability: DriverAvailability } | undefined> {
    const [row] = await this.db.query<{ verification: DriverVerification; availability: DriverAvailability }[]>(
      'SELECT verification, availability FROM drivers WHERE user_id = $1',
      [userId],
    );
    return row;
  }
}
