import { type AdminStaffListQuery, type StaffAccountDetail, type StaffAccountItem, type StaffSessionItem, SUPER_ADMIN_ROLE_SLUG } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { KeysetCursor } from '../shared/pagination/cursor';
import type { StaffRole } from './domain/attribute-rules';

// Postgres UPDATE/DELETE through TypeORM's query() resolves to [rows, rowCount]
type Updated<T> = [T[], number];

export type LockedStaffUser = { id: string; status: 'active' | 'disabled'; isSuperAdminFlag: boolean; linkedUserId: string | null; disabledAt: string | null };

const iso = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
// A session StaffAuthRepository.validateAndSlideSession would still accept
const LIVE = `u.status = 'active' AND s.revoked_at IS NULL AND s.expires_at > now() AND s.last_seen_at > now() - interval '30 minutes'`;
// Never token_hash or csrf_token
const SESSION = `s.id, ${iso('s.created_at')} AS "createdAt", ${iso('s.last_seen_at')} AS "lastSeenAt", ${iso('s.expires_at')} AS "expiresAt",
  s.created_ip AS "createdIp", s.user_agent AS "userAgent"`;
const SESSION_JSON = `json_build_object('id', s.id, 'createdAt', ${iso('s.created_at')}, 'lastSeenAt', ${iso('s.last_seen_at')},
  'expiresAt', ${iso('s.expires_at')}, 'createdIp', s.created_ip, 'userAgent', s.user_agent)`;
// isSuperAdmin as the guard has it: the flag and the role
const ITEM = `u.id, u.email, u.display_name AS "displayName", u.status,
  (u.is_super_admin AND EXISTS (SELECT 1 FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id
                                WHERE a.staff_user_id = u.id AND r.slug = '${SUPER_ADMIN_ROLE_SLUG}')) AS "isSuperAdmin",
  u.linked_user_id AS "linkedUserId", ${iso('u.disabled_at')} AS "disabledAt", ${iso('u.created_at')} AS "createdAt",
  coalesce((SELECT json_agg(json_build_object('id', r.id, 'slug', r.slug, 'name', r.name, 'isSystem', r.is_system) ORDER BY r.slug COLLATE "C")
            FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id WHERE a.staff_user_id = u.id), '[]') AS roles,
  (SELECT count(*)::int FROM staff_sessions s WHERE s.staff_user_id = u.id AND ${LIVE}) AS "activeSessionCount"`;
// Locked rows' sessions, revoked in id order: the same order as StaffAuthRepository.revokeAllSessions, so a self
// logout-all and an admin revoke-all or disable queue instead of deadlocking
const REVOKE_ALL = `WITH locked AS (SELECT id FROM staff_sessions WHERE staff_user_id = $1 AND revoked_at IS NULL ORDER BY id FOR UPDATE)
  UPDATE staff_sessions s SET revoked_at = now() FROM locked WHERE s.id = locked.id RETURNING s.id`;

// Staff account reads and writes. Writes take the caller's manager: they run inside AdminStaffService's transaction,
// after its locks (staff_users, then staff_roles: the order AdminRolesService and StaffAuthRepository use too).
@Injectable()
export class AdminStaffRepository {
  // Newest first; a filter left out ($n IS NULL) matches everything. cursorAt keeps microseconds and (created_at, id)
  // breaks ties, so staff sharing a created_at are never skipped or repeated.
  list(db: DataSource, q: AdminStaffListQuery, search: string | null, after: KeysetCursor | null, limit: number): Promise<(StaffAccountItem & { cursorAt: string })[]> {
    return db.query(
      `SELECT ${ITEM}, to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM staff_users u
       WHERE ($1::text IS NULL OR u.status = $1)
         AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM staff_role_assignments a WHERE a.staff_user_id = u.id AND a.role_id = $2))
         AND ($3::text IS NULL OR u.email ILIKE $3 ESCAPE '\\' OR u.display_name ILIKE $3 ESCAPE '\\')
         AND ($4::timestamptz IS NULL OR (u.created_at, u.id) < ($4, $5::uuid))
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT $6`,
      [q.status ?? null, q.roleId ?? null, search, after?.at ?? null, after?.id ?? null, limit],
    );
  }

  async detail(db: EntityManager, id: string): Promise<StaffAccountDetail | undefined> {
    const [row] = await db.query<StaffAccountDetail[]>(
      `SELECT ${ITEM},
              coalesce((SELECT json_agg(${SESSION_JSON} ORDER BY s.created_at DESC, s.id)
                        FROM staff_sessions s WHERE s.staff_user_id = u.id AND ${LIVE}), '[]') AS "activeSessions"
       FROM staff_users u WHERE u.id = $1`,
      [id],
    );
    return row;
  }

  // Level 1, one statement in id order: crossed writes (A edits B, B edits A) queue instead of deadlocking. NO KEY
  // UPDATE waits for a login's FOR SHARE (createSessionIfEligible) and makes AdminRolesService.lockActor wait, and
  // freezes these accounts' role assignments. withSuperAdmins: also every active super admin, so two of them disabling
  // each other queue too.
  lockUsers(tx: EntityManager, ids: readonly string[], withSuperAdmins: boolean): Promise<LockedStaffUser[]> {
    return tx.query(
      `SELECT id, status, is_super_admin AS "isSuperAdminFlag", linked_user_id AS "linkedUserId", ${iso('disabled_at')} AS "disabledAt"
       FROM staff_users WHERE id = ANY($1::uuid[]) OR ($2 AND status = 'active' AND is_super_admin)
       ORDER BY id FOR NO KEY UPDATE`,
      [ids, withSuperAdmins],
    );
  }

  roleIdsOf(tx: EntityManager, staffUserIds: readonly string[]): Promise<{ staffUserId: string; roleId: string }[]> {
    return tx.query(
      `SELECT staff_user_id AS "staffUserId", role_id AS "roleId" FROM staff_role_assignments WHERE staff_user_id = ANY($1::uuid[])`,
      [staffUserIds],
    );
  }

  // A statement after the lock, over locked rows only: the flag and the role, both read as committed now
  async effectiveSuperAdmins(tx: EntityManager, lockedIds: readonly string[]): Promise<string[]> {
    const rows = await tx.query<{ id: string }[]>(
      `SELECT u.id FROM staff_users u
       WHERE u.id = ANY($1::uuid[]) AND u.status = 'active' AND u.is_super_admin
         AND EXISTS (SELECT 1 FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id WHERE a.staff_user_id = u.id AND r.slug = $2)`,
      [lockedIds, SUPER_ADMIN_ROLE_SLUG],
    );
    return rows.map((r) => r.id);
  }

  // Roles as the attribute rules read them, after their level 2 lock
  roles(tx: EntityManager, ids: readonly string[]): Promise<StaffRole[]> {
    return tx.query(
      `SELECT r.id, r.slug, r.is_system AS "isSystem",
              ARRAY(SELECT p.permission FROM staff_role_permissions p WHERE p.role_id = r.id ORDER BY p.permission) AS permissions,
              ARRAY(SELECT ab.role_id::text FROM staff_role_assignable_by ab WHERE ab.assigner_role_id = r.id ORDER BY 1) AS "invitableRoleIds"
       FROM staff_roles r WHERE r.id = ANY($1::uuid[]) ORDER BY r.slug COLLATE "C"`,
      [ids],
    );
  }

  // Guarded on the current status: undefined when the account already has the new one
  async setStatus(tx: EntityManager, id: string, to: 'active' | 'disabled'): Promise<{ disabledAt: string | null } | undefined> {
    const [rows] = await tx.query<Updated<{ disabledAt: string | null }>>(
      `UPDATE staff_users SET status = $2::text, disabled_at = CASE WHEN $2::text = 'disabled' THEN now() END
       WHERE id = $1 AND status <> $2::text RETURNING ${iso('disabled_at')} AS "disabledAt"`,
      [id, to],
    );
    return rows[0];
  }

  async revokeAllSessions(tx: EntityManager, staffUserId: string): Promise<number> {
    const [rows] = await tx.query<Updated<unknown>>(REVOKE_ALL, [staffUserId]);
    return rows.length;
  }

  // Only a live session of this staff member: another one's id reads as unknown
  async revokeSession(tx: EntityManager, sessionId: string, staffUserId: string): Promise<StaffSessionItem | undefined> {
    const [rows] = await tx.query<Updated<StaffSessionItem>>(
      `UPDATE staff_sessions s SET revoked_at = now() WHERE s.id = $1 AND s.staff_user_id = $2 AND s.revoked_at IS NULL RETURNING ${SESSION}`,
      [sessionId, staffUserId],
    );
    return rows[0];
  }

  // Unchanged assignments keep who made them and when
  async replaceRoles(tx: EntityManager, id: string, remove: readonly string[], add: readonly string[], assignedBy: string): Promise<void> {
    await tx.query('DELETE FROM staff_role_assignments WHERE staff_user_id = $1 AND role_id = ANY($2::uuid[])', [id, remove]);
    await tx.query(
      `INSERT INTO staff_role_assignments (staff_user_id, role_id, assigned_by) SELECT $1, r, $3 FROM unnest($2::uuid[]) r ORDER BY r`,
      [id, add, assignedBy],
    );
  }

  // A plain read: no lock, so it adds nothing to the lock order
  async linkedUserTaken(tx: EntityManager, linkedUserId: string, excludeId: string): Promise<boolean> {
    return (await tx.query<unknown[]>('SELECT 1 FROM staff_users WHERE linked_user_id = $1 AND id <> $2', [linkedUserId, excludeId])).length > 0;
  }

  async setLinkedUser(tx: EntityManager, id: string, linkedUserId: string | null): Promise<void> {
    await tx.query('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [id, linkedUserId]);
  }
}
