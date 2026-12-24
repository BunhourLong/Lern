import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { DISCONNECT_SESSIONS } from './session-room';

// Postgres UPDATE through TypeORM's query() resolves to [rows, rowCount]
type Updated<T> = [T[], number];

// Every method takes the caller's transaction: SessionsService owns the boundaries
@Injectable()
export class SessionsRepository {
  async insert(tx: EntityManager, userId: string, familyId: string, tokenHash: string, ttlSeconds: number): Promise<void> {
    await tx.query(
      `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + $4 * interval '1 second')`,
      [userId, familyId, tokenHash, ttlSeconds],
    );
  }

  // Guarded: only a live, unexpired token is claimed, so a token rotates exactly once even under races
  async claim(tx: EntityManager, tokenHash: string): Promise<{ userId: string; familyId: string } | undefined> {
    const [rows] = await tx.query<Updated<{ userId: string; familyId: string }>>(
      `UPDATE refresh_tokens SET revoked_at = now()
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
       RETURNING user_id AS "userId", family_id AS "familyId"`,
      [tokenHash],
    );
    return rows[0];
  }

  // Presenting an already-revoked token means it was copied: kill every live token in its family
  async revokeFamilyIfReused(tx: EntityManager, tokenHash: string): Promise<void> {
    await tx.query(
      `UPDATE refresh_tokens SET revoked_at = now()
       WHERE revoked_at IS NULL
         AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1 AND revoked_at IS NOT NULL)`,
      [tokenHash],
    );
  }

  // The family of a token, for taking the family lock: a plain read, no locks
  async familyOf(tx: EntityManager, tokenHash: string): Promise<string | undefined> {
    const rows: { familyId: string }[] = await tx.query(
      `SELECT family_id AS "familyId" FROM refresh_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0]?.familyId;
  }

  // Serialises logout against any rotation of the same family: refresh takes this before its
  // claim(), logout takes it before revoking. A rotation is then either fully committed (visible
  // to the revoking UPDATE's snapshot) or blocked behind the lock — row locks alone cannot see a
  // token a concurrent rotation inserts, because that row postdates the revoking statement's snapshot
  async lockFamily(tx: EntityManager, familyId: string): Promise<void> {
    // hashtextextended maps the UUID to a bigint key; a collision with another family only adds
    // spurious serialization, which is harmless
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [familyId]);
  }

  // When this user's sign-in began, or undefined once it has no usable refresh token
  async liveStart(tx: EntityManager, userId: string, familyId: string): Promise<Date | undefined> {
    const [row] = await tx.query<{ startedAt: Date; live: boolean | null }[]>(
      `SELECT min(created_at) AS "startedAt", bool_or(revoked_at IS NULL AND expires_at > now()) AS live
       FROM refresh_tokens WHERE family_id = $1 AND user_id = $2`,
      [familyId, userId],
    );
    return row.live ? row.startedAt : undefined;
  }

  // New families are excluded by the user lock. Include recently closed families in the disconnect:
  // a socket can outlive ordinary logout by the remaining lifetime of its access token.
  async revokeAll(tx: EntityManager, userId: string): Promise<number> {
    const families = await tx.query<{ id: string; live: boolean }[]>(
      `SELECT family_id AS id, bool_or(revoked_at IS NULL) AS live
       FROM refresh_tokens WHERE user_id = $1 AND (revoked_at IS NULL OR revoked_at >= now() - interval '15 minutes')
       GROUP BY family_id ORDER BY family_id`,
      [userId],
    );
    for (const family of families) {
      if (family.live) await this.lockFamily(tx, family.id);
    }
    // A fresh statement sees the successor of any rotation we waited behind. Even zero sessions
    // can have connected sockets. The room list is frozen here so delayed delivery spares later logins.
    const [row] = await tx.query<{ sessions: number }[]>(
      `WITH revoked AS (
         UPDATE refresh_tokens SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL RETURNING family_id, expires_at
       ), queued AS (
         INSERT INTO outbox_events (topic, recipients, payload) VALUES ($2, ARRAY[$1]::uuid[], to_jsonb($3::uuid[]))
       )
       SELECT count(DISTINCT family_id)::int AS sessions FROM revoked WHERE expires_at > now()`,
      [userId, DISCONNECT_SESSIONS, families.map((f) => f.id)],
    );
    return row.sessions;
  }

  // Logout: kill every live token in the family. The caller has proven possession of a token of
  // this family and holds the family lock
  async revokeFamily(tx: EntityManager, familyId: string): Promise<void> {
    await tx.query(
      `UPDATE refresh_tokens SET revoked_at = now()
       WHERE revoked_at IS NULL AND family_id = $1`,
      [familyId],
    );
  }
}
