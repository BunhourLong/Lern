import type { AdminInviteListQuery, StaffInviteItem, StaffInviteStatus } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { KeysetCursor } from '../shared/pagination/cursor';

const iso = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const STATUS = `CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted' WHEN i.revoked_at IS NOT NULL THEN 'revoked'
  WHEN i.expires_at <= now() THEN 'expired' ELSE 'open' END`;
// Never token_hash: the only statement that names it is the accept lookup (and the insert)
const ITEM = `i.id, i.email, i.display_name AS "displayName", i.role_id AS "roleId", i.invited_by AS "invitedBy", ${STATUS} AS status,
  ${iso('i.expires_at')} AS "expiresAt", ${iso('i.accepted_at')} AS "acceptedAt", ${iso('i.revoked_at')} AS "revokedAt",
  ${iso('i.created_at')} AS "createdAt"`;

export type InviteRef = { id: string; email: string; displayName: string; roleId: string; invitedBy: string };

// Invite reads and writes. Writes take the caller's manager: they run inside AdminInvitesService's transaction, after its
// locks (staff_users, then staff_roles, then staff_invites: the first two in the order every staff and role write uses).
@Injectable()
export class AdminInvitesRepository {
  // Newest first; a filter left out ($n IS NULL) matches everything. cursorAt keeps microseconds and (created_at, id)
  // breaks ties, so invites sharing a created_at are never skipped or repeated.
  list(db: DataSource, q: AdminInviteListQuery, after: KeysetCursor | null, limit: number): Promise<(StaffInviteItem & { cursorAt: string })[]> {
    return db.query(
      `SELECT ${ITEM}, to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM staff_invites i
       WHERE ($1::text IS NULL OR ${STATUS} = $1)
         AND ($2::timestamptz IS NULL OR (i.created_at, i.id) < ($2, $3::uuid))
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT $4`,
      [q.status ?? null, after?.at ?? null, after?.id ?? null, limit],
    );
  }

  async item(db: EntityManager, id: string): Promise<StaffInviteItem | undefined> {
    const [row] = await db.query<StaffInviteItem[]>(`SELECT ${ITEM} FROM staff_invites i WHERE i.id = $1`, [id]);
    return row;
  }

  // A plain read, no lock: what the accept or revoke needs to know which rows to lock
  async findByTokenHash(db: EntityManager, tokenHash: string): Promise<InviteRef | undefined> {
    const [row] = await db.query<InviteRef[]>(
      `SELECT id, email, display_name AS "displayName", role_id AS "roleId", invited_by AS "invitedBy" FROM staff_invites WHERE token_hash = $1`,
      [tokenHash],
    );
    return row;
  }

  async roleIdOf(db: EntityManager, id: string): Promise<string | undefined> {
    const [row] = await db.query<{ roleId: string }[]>('SELECT role_id AS "roleId" FROM staff_invites WHERE id = $1', [id]);
    return row?.roleId;
  }

  // Level 3. The caller re-reads the row's state in a later statement (item), never from this one.
  async lock(tx: EntityManager, id: string): Promise<void> {
    await tx.query('SELECT 1 FROM staff_invites WHERE id = $1 FOR UPDATE', [id]);
  }

  // Level 3 for a create: the email's open invite, if any (lower(email): the open-invite index's expression). A concurrent
  // accept holding it makes this wait, and the row drops out once that accept commits.
  lockOpen(tx: EntityManager, email: string): Promise<{ id: string; expired: boolean }[]> {
    return tx.query(
      `SELECT id, expires_at <= now() AS expired FROM staff_invites WHERE lower(email) = $1 AND accepted_at IS NULL AND revoked_at IS NULL FOR UPDATE`,
      [email],
    );
  }

  // Any status: a disabled account still owns its email
  async staffEmailTaken(tx: EntityManager, email: string): Promise<boolean> {
    return (await tx.query<unknown[]>('SELECT 1 FROM staff_users WHERE lower(email) = $1', [email])).length > 0;
  }

  async insert(tx: EntityManager, invite: Omit<InviteRef, 'id'>, tokenHash: string, ttlHours: number): Promise<string> {
    const [{ id }] = await tx.query<{ id: string }[]>(
      `INSERT INTO staff_invites (email, display_name, role_id, invited_by, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING id`,
      [invite.email, invite.displayName, invite.roleId, invite.invitedBy, tokenHash, ttlHours],
    );
    return id;
  }

  // After lock + item showed the row open
  async close(tx: EntityManager, id: string, to: Extract<StaffInviteStatus, 'accepted' | 'revoked'>): Promise<void> {
    await tx.query(`UPDATE staff_invites SET ${to === 'accepted' ? 'accepted_at' : 'revoked_at'} = now() WHERE id = $1`, [id]);
  }

  // The invitee's account: the invite's email and name, its role, assigned by the inviter
  async createStaff(tx: EntityManager, invite: InviteRef, passwordHash: string): Promise<string> {
    const [{ id }] = await tx.query<{ id: string }[]>(`INSERT INTO staff_users (email, display_name) VALUES ($1, $2) RETURNING id`, [
      invite.email,
      invite.displayName,
    ]);
    await tx.query('INSERT INTO staff_credentials (staff_user_id, password_hash) VALUES ($1, $2)', [id, passwordHash]);
    await tx.query('INSERT INTO staff_role_assignments (staff_user_id, role_id, assigned_by) VALUES ($1, $2, $3)', [id, invite.roleId, invite.invitedBy]);
    return id;
  }
}
