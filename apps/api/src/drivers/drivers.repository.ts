import {
  type AdminDriverBalance,
  type AdminDriverDetail,
  type AdminDriverState,
  type AdminDriverVerificationDetail,
  type AdminDriverVerificationHistoryPage,
  type AdminDriverVerificationItem,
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
  type RideStatus,
  type VerificationRefusalReason,
  driverTransition,
} from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import type { KeysetCursor } from '../shared/pagination/cursor';
import type { GuidanceInput } from './domain/driver-guidance';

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
// A capture past its window reads expired before anything writes it
const LAZY_STATUS = `CASE WHEN status = 'pending_capture' AND expires_at <= now() THEN 'expired' ELSE status END`;
// What the driver sees of an attempt: never decided_by, decision_summary or licence_qr_text, and never the staff note
// (decisionReason is always null; released apps expect the key)
const ATTEMPT = `id, provider, ${LAZY_STATUS} AS status,
  liveness_prompt AS "livenessPrompt", ${iso('expires_at')} AS "expiresAt", NULL::text AS "decisionReason",
  ${iso('created_at')} AS "createdAt"`;

// When a capped driver ($1, $2 attempts per 24 hours) may start again: 24 hours after their $2th latest attempt, rounded
// up 1 ms so a retry at that instant is never early. NULL = free to start now. The one rule behind the 429 and retryAt.
const RETRY_AT = `(SELECT ${iso("(created_at + interval '24 hours 1 millisecond')")}
  FROM (SELECT created_at FROM driver_verifications WHERE driver_id = $1 ORDER BY created_at DESC OFFSET $2::int - 1 LIMIT 1) capping
  WHERE created_at > now() - interval '24 hours')`;

// What staff review sees of an attempt (v) and its driver (d): the licence text and who decided too, never a phone
const ADMIN_ITEM = `v.id, v.driver_id AS "driverId", v.provider, ${iso('v.created_at')} AS "createdAt"`;
const ADMIN_DETAIL = `${ADMIN_ITEM},
  CASE WHEN v.status = 'pending_capture' AND v.expires_at <= now() THEN 'expired' ELSE v.status END AS status,
  v.liveness_prompt AS "livenessPrompt", v.licence_qr_text AS "licenceQrText", ${iso('v.expires_at')} AS "expiresAt",
  v.decision_reason AS "decisionReason", v.refusal_reason AS "refusalReason", v.decided_by AS "decidedBy", ${iso('v.decided_at')} AS "decidedAt",
  json_build_object('userId', d.user_id, 'verification', d.verification) AS driver`;

@Injectable()
export class DriversRepository {
  constructor(private readonly db: DataSource) {}

  // false when the user already has a profile (primary key), so parallel applications create one row
  async insert(tx: EntityManager, userId: string, input: ApplyDriver): Promise<boolean> {
    const rows = await tx.query<unknown[]>(
      `INSERT INTO drivers (user_id, vehicle_type, plate) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO NOTHING
       RETURNING user_id`,
      [userId, input.vehicleType, input.plate],
    );
    return rows.length === 1;
  }

  // The profile and what its guidance is made of, in one statement: one snapshot, no lock
  async find(
    userId: string,
    attemptLimit: number,
    m: EntityManager = this.db.manager,
  ): Promise<(Omit<DriverProfile, 'guidance'> & Pick<GuidanceInput, 'attempt' | 'retryAt'>) | undefined> {
    const [row] = await m.query<(Omit<DriverProfile, 'guidance'> & Pick<GuidanceInput, 'attempt' | 'retryAt'>)[]>(
      `SELECT ${PROFILE}, latest.attempt, ${RETRY_AT} AS "retryAt"
       FROM drivers d
       LEFT JOIN LATERAL (
         SELECT json_build_object('status', ${LAZY_STATUS}, 'refusalReason', refusal_reason) AS attempt
         FROM driver_verifications WHERE driver_id = d.user_id ORDER BY created_at DESC, id DESC LIMIT 1
       ) latest ON true
       WHERE d.user_id = $1`,
      [userId, attemptLimit],
    );
    return row;
  }

  async verification(userId: string, manager = this.db.manager): Promise<DriverVerification | undefined> {
    const [row] = await manager.query<{ verification: DriverVerification }[]>(
      'SELECT verification FROM drivers WHERE user_id = $1',
      [userId],
    );
    return row?.verification;
  }

  // One guarded move of the availability machine, logged in the same statement; false = the driver isn't in
  // the move's `from` state, isn't verified (go_online), or (with limitMinor) owes more than it. The debt guard sits in
  // the UPDATE's own snapshot, so a ride end committing its debit and debt_stop together is seen whole or not at all.
  async move(m: EntityManager, driverId: string, action: DriverAvailabilityAction, limitMinor?: number): Promise<boolean> {
    const { from, to } = driverTransition(action);
    const debt = limitMinor === undefined ? '' : ` AND ${KHR_BALANCE} >= -$5::bigint`;
    // A suspend or ban committing after the caller read `verified` must still stop the driver going online
    const verified = action === 'go_online' ? ` AND verification = 'verified'` : '';
    const rows = await m.query<unknown[]>(
      `WITH moved AS (
         UPDATE drivers SET availability = $3 WHERE user_id = $1 AND availability = $2${verified}${debt} RETURNING user_id
       )
       INSERT INTO driver_availability_events (driver_id, action, from_state, to_state)
       SELECT user_id, $4, $2, $3 FROM moved
       RETURNING id`,
      limitMinor === undefined ? [driverId, from, to, action] : [driverId, from, to, action, limitMinor],
    );
    return rows.length === 1;
  }

  // The caller's active ride as a passenger; the statuses match the rides_one_active_per_rider index
  async passengerRideStatus(tx: EntityManager, userId: string): Promise<RideStatus | undefined> {
    const [row] = await tx.query<{ status: RideStatus }[]>(
      `SELECT status FROM rides WHERE rider_id = $1 AND status IN ('searching', 'driver_assigned', 'driver_arrived', 'in_progress')`,
      [userId],
    );
    return row?.status;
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

  // Staff views of one driver: never the phone, the staff note, the licence text, the liveness prompt or who decided
  async adminDetail(userId: string): Promise<AdminDriverDetail | undefined> {
    const [row] = await this.db.query<AdminDriverDetail[]>(
      `SELECT user_id AS "userId", ${PROFILE}, ${iso('created_at')} AS "appliedAt" FROM drivers WHERE user_id = $1`,
      [userId],
    );
    return row;
  }

  verificationHistory(
    driverId: string,
    after: KeysetCursor | null,
    limit: number,
  ): Promise<(AdminDriverVerificationHistoryPage['items'][number] & { cursorAt: string })[]> {
    return this.db.query(
      `SELECT id, provider, ${LAZY_STATUS} AS status, refusal_reason AS "refusalReason", ${iso('created_at')} AS "createdAt",
         ${iso('decided_at')} AS "decidedAt", to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM driver_verifications
       WHERE driver_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
       ORDER BY created_at DESC, id DESC
       LIMIT $4`,
      [driverId, after?.at ?? null, after?.id ?? null, limit],
    );
  }

  // json_build_object puts the numeric sum on the wire as a number
  async balance(driverId: string): Promise<AdminDriverBalance> {
    const [{ balance }] = await this.db.query<{ balance: AdminDriverBalance }[]>(
      `SELECT json_build_object('balanceMinor', ${KHR_BALANCE}, 'currency', 'KHR') AS balance`,
      [driverId],
    );
    return balance;
  }

  // Lock order for verification writes: this drivers row first, then driver_verifications
  async lockVerification(tx: EntityManager, userId: string): Promise<DriverVerification | undefined> {
    return (await this.lockState(tx, userId))?.verification;
  }

  async lockState(tx: EntityManager, userId: string): Promise<AdminDriverState | undefined> {
    const [row] = await tx.query<AdminDriverState[]>('SELECT verification, availability FROM drivers WHERE user_id = $1 FOR UPDATE', [userId]);
    return row;
  }

  // Guarded staff move of the verification; false = the driver isn't in any of `from`
  async setVerification(tx: EntityManager, userId: string, from: readonly DriverVerification[], to: DriverVerification): Promise<boolean> {
    const [, moved] = await tx.query<[unknown, number]>(
      'UPDATE drivers SET verification = $2 WHERE user_id = $1 AND verification = ANY($3::text[])',
      [userId, to, from],
    );
    return moved === 1;
  }

  // Called with the drivers row already locked (lockVerification). undefined = not the caller's open attempt. The deadline
  // is the database clock at this statement: now() is frozen at the transaction start, before the lock wait.
  async submit(tx: EntityManager, id: string, driverId: string, licenceQrText: string | null): Promise<DriverVerificationAttempt | undefined> {
    const [rows] = await tx.query<[DriverVerificationAttempt[], number]>(
      `UPDATE driver_verifications SET status = 'submitted', licence_qr_text = $3, updated_at = now()
       WHERE id = $1 AND driver_id = $2 AND status = 'pending_capture' AND expires_at > clock_timestamp()
       RETURNING ${ATTEMPT}`,
      [id, driverId, licenceQrText],
    );
    return rows[0];
  }

  async attempt(m: EntityManager, id: string, driverId: string): Promise<DriverVerificationAttempt | undefined> {
    const [row] = await m.query<DriverVerificationAttempt[]>(
      `SELECT ${ATTEMPT} FROM driver_verifications WHERE id = $1 AND driver_id = $2`,
      [id, driverId],
    );
    return row;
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

  async retryAt(tx: EntityManager, driverId: string, attemptLimit: number): Promise<string | null> {
    const [{ retryAt }] = await tx.query<{ retryAt: string | null }[]>(`SELECT ${RETRY_AT} AS "retryAt"`, [driverId, attemptLimit]);
    return retryAt;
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
    await this.announce(tx, userId);
  }

  // Tells the driver's app to re-read its profile and attempt; inside the transaction of the change it announces
  async announce(tx: EntityManager, userId: string): Promise<void> {
    await tx.query(`INSERT INTO outbox_events (topic, recipients, payload) VALUES ($1, ARRAY[$2]::uuid[], '{}')`, [
      DRIVER_UPDATED_EVENT,
      userId,
    ]);
  }

  // Staff review queue: submitted attempts, oldest first. cursorAt keeps microseconds; (created_at, id) breaks ties.
  // shortcut: filters and sorts without a (status, created_at) index; add a partial index on submitted once the queue
  // or the table grows past a few thousand rows.
  reviewQueue(after: KeysetCursor | null, limit: number): Promise<(AdminDriverVerificationItem & { cursorAt: string })[]> {
    return this.db.query(
      `SELECT ${ADMIN_ITEM}, to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM driver_verifications v
       WHERE v.status = 'submitted' AND ($1::timestamptz IS NULL OR (v.created_at, v.id) > ($1, $2::uuid))
       ORDER BY v.created_at, v.id
       LIMIT $3`,
      [after?.at ?? null, after?.id ?? null, limit],
    );
  }

  async reviewDetail(m: EntityManager, id: string): Promise<AdminDriverVerificationDetail | undefined> {
    const [row] = await m.query<AdminDriverVerificationDetail[]>(
      `SELECT ${ADMIN_DETAIL} FROM driver_verifications v JOIN drivers d ON d.user_id = v.driver_id WHERE v.id = $1`,
      [id],
    );
    return row;
  }

  // driver_id never changes, so this needs no lock
  async attemptDriverId(m: EntityManager, id: string): Promise<string | undefined> {
    const [row] = await m.query<{ driverId: string }[]>('SELECT driver_id AS "driverId" FROM driver_verifications WHERE id = $1', [id]);
    return row?.driverId;
  }

  // Called with the drivers row already locked (lockVerification). false = the attempt isn't waiting for a decision.
  async decide(
    tx: EntityManager,
    id: string,
    driverId: string,
    status: 'approved' | 'rejected',
    staffUserId: string,
    note: string | null,
    refusalReason: VerificationRefusalReason | null,
  ): Promise<boolean> {
    const [, decided] = await tx.query<[unknown, number]>(
      `UPDATE driver_verifications SET status = $3, decided_by = $4, decided_at = now(), decision_reason = $5, refusal_reason = $6,
              updated_at = now()
       WHERE id = $1 AND driver_id = $2 AND status = 'submitted'`,
      [id, driverId, status, staffUserId, note, refusalReason],
    );
    return decided === 1;
  }

  async latestAttempt(driverId: string): Promise<DriverVerificationAttempt | undefined> {
    const [row] = await this.db.query<DriverVerificationAttempt[]>(
      `SELECT ${ATTEMPT} FROM driver_verifications WHERE driver_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [driverId],
    );
    return row;
  }

  async state(
    userId: string,
    m: EntityManager = this.db.manager,
  ): Promise<{ verification: DriverVerification; availability: DriverAvailability } | undefined> {
    const [row] = await m.query<{ verification: DriverVerification; availability: DriverAvailability }[]>(
      'SELECT verification, availability FROM drivers WHERE user_id = $1',
      [userId],
    );
    return row;
  }
}
