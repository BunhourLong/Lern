import { type StaffSummary, SUPER_ADMIN_ROLE_SLUG } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { StaffSessionContext } from './admin.decorators';
import type { StaffRole } from './domain/attribute-rules';

// Postgres UPDATE through TypeORM's query() resolves to [rows, rowCount]
type Updated<T> = [T[], number];

type SessionRow = Omit<StaffSummary, 'isSuperAdmin'> & {
  sessionId: string;
  csrfToken: string;
  linkedUserId: string | null;
  isSuperAdminFlag: boolean;
  roles: StaffRole[];
};

// passwordUpdatedAt stays Postgres text: it round-trips through Redis to the microsecond, which a JS Date would not
export type StaffAccount = StaffSummary & {
  status: 'active' | 'disabled';
  passwordHash: string;
  isLocked: boolean;
  passwordUpdatedAt: string;
};

const MAX_FAILED = 5;

// Every deadline (lockout, 8 h session, 30 min idle) is the database's now(): one clock for every API instance
@Injectable()
export class StaffAuthRepository {
  constructor(private readonly db: DataSource) {}

  async findAccountByEmail(email: string): Promise<StaffAccount | undefined> {
    const rows = await this.db.query<StaffAccount[]>(
      `SELECT u.id, u.email, u.display_name AS "displayName", u.is_super_admin AS "isSuperAdmin", u.status,
              c.password_hash AS "passwordHash", (c.locked_until IS NOT NULL AND c.locked_until > now()) AS "isLocked",
              c.password_updated_at::text AS "passwordUpdatedAt"
       FROM staff_users u JOIN staff_credentials c ON c.staff_user_id = u.id
       WHERE lower(u.email) = $1`,
      [email],
    );
    return rows[0];
  }

  // One atomic statement, so parallel wrong passwords can't skip the lock. A lapsed lock starts a fresh count; a live
  // lock is left alone, so a wrong password still in flight never extends it.
  async recordFailedLogin(staffUserId: string): Promise<void> {
    await this.db.query(
      `UPDATE staff_credentials SET
         failed_attempts = CASE WHEN locked_until <= now() THEN 1 ELSE failed_attempts + 1 END,
         locked_until = CASE WHEN locked_until <= now() THEN NULL
                             WHEN failed_attempts + 1 >= $2 THEN now() + interval '15 minutes'
                             ELSE locked_until END,
         updated_at = now()
       WHERE staff_user_id = $1 AND (locked_until IS NULL OR locked_until <= now())`,
      [staffUserId, MAX_FAILED],
    );
  }

  // True while the account may still sign in with the password just checked: re-read after the slow steps (scrypt,
  // MFA), before acting on them
  async isEligible(staffUserId: string, expectedPasswordUpdatedAt: string): Promise<boolean> {
    const rows = await this.db.query<unknown[]>(
      `SELECT 1 FROM staff_users u JOIN staff_credentials c ON c.staff_user_id = u.id
       WHERE u.id = $1 AND u.status = 'active' AND (c.locked_until IS NULL OR c.locked_until <= now())
         AND c.password_updated_at = $2::timestamptz`,
      [staffUserId, expectedPasswordUpdatedAt],
    );
    return rows.length > 0;
  }

  // Null means refuse. FOR SHARE conflicts with a disable's row lock: an uncommitted disable makes this wait, and once
  // it commits the row is re-checked and no longer matches. A plain EXISTS (and the FK check's FOR KEY SHARE) would
  // not wait. The reset is guarded on unlocked (re-checked on the latest row if a failure locked it during scrypt or
  // MFA), and the session exists only if the reset happened. The email and password must still be the ones the login
  // checked: a password reset or email change during Duo ends that login.
  async createSessionIfEligible(params: {
    staffUserId: string;
    expectedEmail: string;
    expectedPasswordUpdatedAt: string;
    tokenHash: string;
    csrfToken: string;
    ip: string | undefined;
    userAgent: string | undefined;
  }): Promise<{ sessionId: string; staff: StaffSummary } | null> {
    return this.db.transaction(async (tx) => {
      const locked = await tx.query<unknown[]>(`SELECT id FROM staff_users WHERE id = $1 AND status = 'active' AND email = $2 FOR SHARE`, [
        params.staffUserId,
        params.expectedEmail,
      ]);
      if (!locked.length) return null;
      // A statement of its own, after the lock: one that waited for the lock still reads its pre-wait snapshot in
      // subqueries, and would miss a role change that committed meanwhile. isSuperAdmin as validateAndSlideSession has it.
      const [staff] = await tx.query<StaffSummary[]>(
        `SELECT u.id, u.email, u.display_name AS "displayName",
                (u.is_super_admin AND EXISTS (SELECT 1 FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id
                                              WHERE a.staff_user_id = u.id AND r.slug = $2)) AS "isSuperAdmin"
         FROM staff_users u WHERE u.id = $1`,
        [params.staffUserId, SUPER_ADMIN_ROLE_SLUG],
      );
      const [reset] = await tx.query<Updated<unknown>>(
        `UPDATE staff_credentials SET failed_attempts = 0, locked_until = NULL, updated_at = now()
         WHERE staff_user_id = $1 AND (locked_until IS NULL OR locked_until <= now()) AND password_updated_at = $2::timestamptz
         RETURNING staff_user_id`,
        [params.staffUserId, params.expectedPasswordUpdatedAt],
      );
      if (!reset.length) return null;
      const rows = await tx.query<{ id: string }[]>(
        `INSERT INTO staff_sessions (staff_user_id, token_hash, csrf_token, expires_at, created_ip, user_agent)
         VALUES ($1, $2, $3, now() + interval '8 hours', $4, $5)
         RETURNING id`,
        [params.staffUserId, params.tokenHash, params.csrfToken, params.ip ?? null, params.userAgent ?? null],
      );
      return { sessionId: rows[0].id, staff };
    });
  }

  // Guarded and sliding in one statement: a revoked, expired, idle (30 min) or disabled session reads nothing and
  // is not touched. Roles and permissions are read live in the same statement, so a revocation counts from the next
  // request. (A WITH … SELECT comes back from query() as plain rows, not [rows, rowCount].)
  async validateAndSlideSession(tokenHash: string): Promise<StaffSessionContext | undefined> {
    const [row] = await this.db.query<SessionRow[]>(
      `WITH s AS (
         UPDATE staff_sessions s SET last_seen_at = now()
         FROM staff_users u
         WHERE s.staff_user_id = u.id AND s.token_hash = $1
           AND s.revoked_at IS NULL AND s.expires_at > now() AND s.last_seen_at > now() - interval '30 minutes'
           AND u.status = 'active'
         RETURNING s.id AS "sessionId", s.csrf_token AS "csrfToken", u.id, u.email, u.display_name AS "displayName",
                   u.is_super_admin AS "isSuperAdminFlag", u.linked_user_id AS "linkedUserId"
       )
       SELECT s.*, coalesce(json_agg(json_build_object(
                'id', r.id, 'slug', r.slug, 'isSystem', r.is_system,
                'permissions', ARRAY(SELECT p.permission FROM staff_role_permissions p WHERE p.role_id = r.id ORDER BY p.permission),
                'invitableRoleIds', ARRAY(SELECT ab.role_id FROM staff_role_assignable_by ab WHERE ab.assigner_role_id = r.id ORDER BY ab.role_id)
              ) ORDER BY r.slug) FILTER (WHERE r.id IS NOT NULL), '[]') AS roles
       FROM s
       LEFT JOIN staff_role_assignments a ON a.staff_user_id = s.id
       LEFT JOIN staff_roles r ON r.id = a.role_id
       GROUP BY s."sessionId", s."csrfToken", s.id, s.email, s."displayName", s."isSuperAdminFlag", s."linkedUserId"`,
      [tokenHash],
    );
    if (!row) return undefined;
    const { sessionId, csrfToken, id, email, displayName, linkedUserId, isSuperAdminFlag } = row;
    // Effective super admin needs the flag and the role; on drift the super_admin role grants nothing (fail closed)
    const roles = row.roles.filter((r) => r.slug !== SUPER_ADMIN_ROLE_SLUG || isSuperAdminFlag);
    const isSuperAdmin = roles.some((r) => r.slug === SUPER_ADMIN_ROLE_SLUG);
    return {
      sessionId,
      csrfToken,
      staff: { id, email, displayName, isSuperAdmin },
      staffUserId: id,
      linkedUserId,
      isSuperAdmin,
      roles,
      permissions: [...new Set(roles.flatMap((r) => r.permissions))],
    };
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.db.query(`UPDATE staff_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [sessionId]);
  }

  // Locks the live sessions in id order, as AdminStaffRepository does: a self logout-all and an admin revoke-all or
  // disable queue instead of deadlocking
  async revokeAllSessions(staffUserId: string): Promise<void> {
    await this.db.query(
      `WITH locked AS (SELECT id FROM staff_sessions WHERE staff_user_id = $1 AND revoked_at IS NULL ORDER BY id FOR UPDATE)
       UPDATE staff_sessions s SET revoked_at = now() FROM locked WHERE s.id = locked.id`,
      [staffUserId],
    );
  }
}
