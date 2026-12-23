import type { DriverVerificationStatus, VerificationMediaSlot } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

export type ClaimedMedia = { id: string; objectKey: string; slot: VerificationMediaSlot };

// What staff may see of one slot. nowSec is the database clock in whole epoch seconds, for the view grant's deadline.
export type ViewableAttempt = {
  driverId: string;
  status: DriverVerificationStatus;
  capture: { mediaId: string; objectKey: string; contentType: string } | null;
  nowSec: number;
};

const UPLOADS_PER_ATTEMPT = 15;
// A claim commits before the object is deleted, so no live row ever points at a deleted object. It counts the try and
// leases the row for 10 minutes: a failed delete stays due, and comes back only after the lease.
const CLAIM = `state = 'purge_pending', purge_attempts = purge_attempts + 1, purge_after = now() + interval '10 minutes',
  purge_reason = coalesce(purge_reason, CASE state WHEN 'active' THEN 'expired' ELSE 'orphan' END)`;
const CLAIMED = 'id, object_key AS "objectKey", slot';

@Injectable()
export class VerificationMediaRepository {
  constructor(private readonly db: DataSource) {}

  // driver_id in the same query: someone else's attempt reads like a missing one
  async ownsAttempt(attemptId: string, driverId: string): Promise<boolean> {
    return (await this.db.query<unknown[]>('SELECT 1 FROM driver_verifications WHERE id = $1 AND driver_id = $2', [attemptId, driverId])).length === 1;
  }

  // Viewable: a submitted or refused attempt's active capture that isn't due for purging, so an approval ends viewing at
  // once, before the sweep. undefined = no such attempt.
  async view(m: EntityManager, attemptId: string, slot: VerificationMediaSlot): Promise<ViewableAttempt | undefined> {
    const [row] = await m.query<(Omit<ViewableAttempt, 'capture'> & { mediaId: string | null; objectKey: string; contentType: string })[]>(
      `SELECT v.driver_id AS "driverId", v.status, m.id AS "mediaId", m.object_key AS "objectKey", m.content_type AS "contentType",
              floor(extract(epoch FROM clock_timestamp()))::float8 AS "nowSec"
       FROM driver_verifications v
       LEFT JOIN verification_media m ON m.attempt_id = v.id AND m.slot = $2 AND m.state = 'active'
         AND v.status IN ('submitted', 'rejected') AND (m.purge_after IS NULL OR m.purge_after > clock_timestamp())
       WHERE v.id = $1`,
      [attemptId, slot],
    );
    if (!row) return undefined;
    const { driverId, status, nowSec, mediaId, objectKey, contentType } = row;
    return { driverId, status, nowSec, capture: mediaId === null ? null : { mediaId, objectKey, contentType } };
  }

  // Autocommit, before the bytes go to the store, so a crash after the put leaves a row the sweep finds (orphan after
  // 15 minutes). Reads no drivers row. undefined = not the caller's attempt; id null = open but at the upload cap.
  // shortcut: the cap is counted in this statement, so parallel uploads can pass it by the uploads in flight (at most 2
  // per driver per instance); count under the drivers lock if that ever matters.
  async stage(attemptId: string, driverId: string, slot: VerificationMediaSlot, objectKey: string, contentType: string) {
    const [row] = await this.db.query<{ open: boolean; id: string | null }[]>(
      `WITH a AS (
         SELECT id, status = 'pending_capture' AND expires_at > clock_timestamp() AS open,
                (SELECT count(*) FROM verification_media m WHERE m.attempt_id = v.id) < $6 AS room
         FROM driver_verifications v WHERE id = $1 AND driver_id = $2
       ), staged AS (
         INSERT INTO verification_media (attempt_id, slot, object_key, content_type, state, purge_after)
         SELECT id, $3, $4, $5, 'staging', now() + interval '15 minutes' FROM a WHERE open AND room
         RETURNING id
       )
       SELECT a.open, (SELECT id FROM staged) AS id FROM a`,
      [attemptId, driverId, slot, objectKey, contentType, UPLOADS_PER_ATTEMPT],
    );
    return row as { open: boolean; id: string | null } | undefined;
  }

  // Under the drivers row lock, in a new statement: the database clock now, not the transaction's frozen start
  async attemptOpen(tx: EntityManager, attemptId: string, driverId: string): Promise<boolean> {
    const rows = await tx.query<unknown[]>(
      `SELECT 1 FROM driver_verifications WHERE id = $1 AND driver_id = $2 AND status = 'pending_capture' AND expires_at > clock_timestamp()`,
      [attemptId, driverId],
    );
    return rows.length === 1;
  }

  // The slot's current capture becomes due at once; afterwards its object is deleted (and the sweep backs that up)
  async retire(tx: EntityManager, attemptId: string, slot: VerificationMediaSlot): Promise<string[]> {
    const [rows] = await tx.query<[{ id: string }[], number]>(
      `UPDATE verification_media SET state = 'purge_pending', purge_reason = 'replaced', purge_after = now()
       WHERE attempt_id = $1 AND slot = $2 AND state = 'active' RETURNING id`,
      [attemptId, slot],
    );
    return rows.map((r) => r.id);
  }

  // Submit holds the captures for review: no deadline until the decision. The UPDATE row-locks them, so a capture the
  // sweep claimed first isn't returned, even when that claim commits while this waits for it.
  async hold(tx: EntityManager, attemptId: string): Promise<VerificationMediaSlot[]> {
    const [rows] = await tx.query<[{ slot: VerificationMediaSlot }[], number]>(
      `UPDATE verification_media SET purge_after = NULL WHERE attempt_id = $1 AND state = 'active' RETURNING slot`,
      [attemptId],
    );
    return rows.map((r) => r.slot);
  }

  // M7.D1 A3: approved captures are due at once, refused ones a week after the decision; they stay active until the
  // sweep takes them, so staff can still view a refused one.
  // shortcut: the hourly media-purge sweep is the only timer, so approved captures wait up to one interval (the A3 SLA
  // is 1 h); add a purge job on decision if the policy needs it faster.
  async retain(tx: EntityManager, attemptId: string, outcome: 'approved' | 'rejected'): Promise<void> {
    await tx.query(
      `UPDATE verification_media SET purge_reason = $2::text,
         purge_after = now() + CASE $2::text WHEN 'rejected' THEN interval '7 days' ELSE interval '0' END
       WHERE attempt_id = $1 AND state = 'active'`,
      [attemptId, outcome],
    );
  }

  // false = the sweep claimed the staged row first, so its object may already be gone
  async activate(tx: EntityManager, id: string): Promise<boolean> {
    const [, n] = await tx.query<[unknown, number]>(
      `UPDATE verification_media m SET state = 'active', purge_after = v.expires_at + interval '1 hour'
       FROM driver_verifications v WHERE m.id = $1 AND m.state = 'staging' AND v.id = m.attempt_id`,
      [id],
    );
    return n === 1;
  }

  // One row, only from `state`: a discard takes only a capture still staging, never one whose promotion committed
  async claim(id: string, state: 'staging' | 'purge_pending'): Promise<ClaimedMedia | undefined> {
    const [rows] = await this.db.query<[ClaimedMedia[], number]>(`UPDATE verification_media SET ${CLAIM} WHERE id = $1 AND state = $2 RETURNING ${CLAIMED}`, [
      id,
      state,
    ]);
    return rows[0];
  }

  // The next due rows that were already due at `cutoff`, so a row whose delete failed in this run (leased past it) waits
  // for a later run. SKIP LOCKED passes over a staged row a promotion is updating.
  async claimDue(cutoff: string, limit: number): Promise<ClaimedMedia[]> {
    const [rows] = await this.db.query<[ClaimedMedia[], number]>(
      `UPDATE verification_media SET ${CLAIM}
       WHERE id IN (
         SELECT id FROM verification_media WHERE state <> 'purged' AND purge_after <= $1::timestamptz
         ORDER BY purge_after LIMIT $2 FOR UPDATE SKIP LOCKED
       )
       RETURNING ${CLAIMED}`,
      [cutoff, limit],
    );
    return rows;
  }

  async clock(): Promise<string> {
    const [{ now }] = await this.db.query<{ now: string }[]>('SELECT clock_timestamp()::text AS now');
    return now;
  }

  async markPurged(id: string): Promise<void> {
    await this.db.query(`UPDATE verification_media SET state = 'purged', purged_at = now() WHERE id = $1 AND state = 'purge_pending'`, [id]);
  }
}
