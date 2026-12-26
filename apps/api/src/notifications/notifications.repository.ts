import type { PushLocale, PushPlatform, RegisterDevice } from '@lern/contracts';
import { ConflictException, Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';

// One phone may sign in to several accounts over time, and one account may have several phones
const MAX_TOKENS_PER_USER = 5;

@Injectable()
export class NotificationsRepository {
  constructor(private readonly db: DataSource) {}

  // The token is the phone: signing in on it takes it over, so the previous user's pushes stop reaching this phone.
  // The DELETE sees the table as it was before this statement, hence the `<> $1` and the limit minus one. The trim
  // never waits: it runs while this holds the upserted token, so waiting for another row deadlocked with the old
  // sign-in's logout. A row someone holds is skipped and the next registration trims it. The DELETE's own `user_id`
  // check is re-read on the newest row, so a token another user took over meanwhile is not trimmed.
  // Its own transaction, so PUT /me/device-token stores its Idempotency-Key receipt with the upsert.
  // An older sign-in never takes a phone from a newer one (a logout that never arrived, then a late PUT): 409.
  async register(
    userId: string,
    sessionId: string | undefined,
    { token, platform, locale }: RegisterDevice,
    lockSession: (tx: EntityManager) => Promise<Date>,
  ): Promise<void> {
    await runIdempotentTx(this.db, async (m) => {
      const sessionStartedAt = await lockSession(m);
      const [{ stored }] = await m.query<{ stored: boolean }[]>(
        `WITH upserted AS (
           INSERT INTO device_tokens (token, user_id, platform, locale, session_id, session_started_at) VALUES ($1, $2, $3, $4, $6, $7)
           ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, locale = EXCLUDED.locale,
             session_id = EXCLUDED.session_id, session_started_at = EXCLUDED.session_started_at, updated_at = now()
           WHERE device_tokens.session_started_at IS NULL OR device_tokens.session_started_at <= EXCLUDED.session_started_at
           RETURNING 1
         ), trimmed AS (
           -- Arrays, not IN: SKIP LOCKED over a join can fail its re-check of a row updated meanwhile
           DELETE FROM device_tokens WHERE user_id = $2 AND token = ANY(ARRAY(
             SELECT token FROM device_tokens WHERE token = ANY(ARRAY(
               SELECT token FROM device_tokens WHERE user_id = $2 AND token <> $1 ORDER BY updated_at DESC OFFSET $5
             )) FOR UPDATE SKIP LOCKED
           ))
         )
         SELECT EXISTS (SELECT 1 FROM upserted) AS stored`,
        [token, userId, platform, locale, MAX_TOKENS_PER_USER - 1, sessionId, sessionStartedAt],
      );
      // Rolls the trim back too
      if (!stored) throw new ConflictException('This phone is registered to a newer sign-in');
    });
  }

  async removeSession(tx: EntityManager, sessionId: string): Promise<void> {
    await tx.query('DELETE FROM device_tokens WHERE session_id = $1', [sessionId]);
  }

  async removeUser(tx: EntityManager, userId: string): Promise<void> {
    await tx.query('DELETE FROM device_tokens WHERE user_id = $1', [userId]);
  }

  // nowMs is the database's clock, so every instance agrees on what has expired
  async targets(userIds: string[]): Promise<{ groups: { locale: PushLocale; tokens: string[] }[]; nowMs: number }> {
    const [row] = await this.db.query<{ groups: { locale: PushLocale; tokens: string[] }[]; nowMs: number }[]>(
      `SELECT COALESCE(
                (SELECT json_agg(json_build_object('locale', locale, 'tokens', tokens) ORDER BY locale)
                 FROM (SELECT locale, array_agg(token) AS tokens FROM device_tokens WHERE user_id = ANY($1::uuid[]) GROUP BY locale) g),
                '[]'::json) AS groups,
              (extract(epoch FROM now()) * 1000)::float8 AS "nowMs"`,
      [userIds],
    );
    return row;
  }

  // Never the token. Capped: parallel register() calls can leave extra rows until the next one trims them.
  devices(userId: string): Promise<{ platform: PushPlatform; locale: PushLocale; updatedAt: Date }[]> {
    return this.db.query(
      'SELECT platform, locale, updated_at AS "updatedAt" FROM device_tokens WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2',
      [userId, MAX_TOKENS_PER_USER],
    );
  }

  async remove(tokens: string[]): Promise<void> {
    await this.db.query('DELETE FROM device_tokens WHERE token = ANY($1::text[])', [tokens]);
  }
}
