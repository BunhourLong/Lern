import type { AdminUserNote } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { KeysetCursor } from '../shared/pagination/cursor';

const NOTE = `n.id, n.body, s.display_name AS "authorName",
  to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"`;

// user_notes: staff notes about an app user, append-only. The caller passes the manager, so a note commits with its
// audit line.
@Injectable()
export class AdminUsersRepository {
  async insertNote(tx: EntityManager, userId: string, staffUserId: string, body: string): Promise<AdminUserNote> {
    const [row] = await tx.query<AdminUserNote[]>(
      `WITH n AS (INSERT INTO user_notes (user_id, staff_user_id, body) VALUES ($1, $2, $3) RETURNING *)
       SELECT ${NOTE} FROM n JOIN staff_users s ON s.id = n.staff_user_id`,
      [userId, staffUserId, body],
    );
    return row;
  }

  // Newest first. cursorAt keeps microseconds and (created_at, id) breaks ties.
  notes(m: EntityManager, userId: string, after: KeysetCursor | null, limit: number): Promise<(AdminUserNote & { cursorAt: string })[]> {
    return m.query(
      `SELECT ${NOTE}, to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM user_notes n JOIN staff_users s ON s.id = n.staff_user_id
       WHERE n.user_id = $1 AND ($2::timestamptz IS NULL OR (n.created_at, n.id) < ($2, $3::uuid))
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT $4`,
      [userId, after?.at ?? null, after?.id ?? null, limit],
    );
  }
}
