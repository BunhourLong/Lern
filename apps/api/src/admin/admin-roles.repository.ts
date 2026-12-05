import { type AdminPermission, type StaffRoleDetail, SUPER_ADMIN_ROLE_SLUG } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { StaffActor, StaffRole } from './domain/attribute-rules';

// What a role write changes, as audited (before/after). invitableRoleIds: the roles this one may invite into, which a
// delete also wipes (ON DELETE CASCADE).
export type StaffRoleSnapshot = {
  id: string;
  slug: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: AdminPermission[];
  assignableByRoleIds: string[];
  invitableRoleIds: string[];
};

// Arrays sorted byte-wise (COLLATE "C"), so the same set always reads the same
const ARRAYS = `
  ARRAY(SELECT p.permission FROM staff_role_permissions p WHERE p.role_id = r.id ORDER BY p.permission COLLATE "C") AS permissions,
  ARRAY(SELECT ab.assigner_role_id::text FROM staff_role_assignable_by ab WHERE ab.role_id = r.id ORDER BY 1) AS "assignableByRoleIds"`;
const iso = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Every method takes the caller's manager: writes run inside the service's transaction, after its locks.
// Lock order, the same in every role write so no two of them wait on each other in a cycle: the actor's staff_users row
// (lockActor), then staff_roles rows in id order (lock), then staff_role_assignable_by rows in key order (lockDelegations).
@Injectable()
export class AdminRolesRepository {
  // Level 1: the actor's account can't be disabled before this commits. Returns the actor's custom role ids for level 2
  // (super_admin is immutable, so its row needn't be locked), or undefined when the account is gone or disabled.
  async lockActor(tx: EntityManager, staffUserId: string): Promise<string[] | undefined> {
    const locked = await tx.query<unknown[]>(`SELECT id FROM staff_users WHERE id = $1 AND status = 'active' FOR SHARE`, [staffUserId]);
    if (!locked.length) return undefined;
    const roles = await tx.query<{ id: string }[]>(
      `SELECT r.id FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id WHERE a.staff_user_id = $1 AND NOT r.is_system`,
      [staffUserId],
    );
    return roles.map((r) => r.id);
  }

  // The actor as StaffAuthRepository.validateAndSlideSession builds it, read inside the transaction after its locks,
  // so a permission revoked while the request waited counts
  async loadActor(tx: EntityManager, staffUserId: string): Promise<StaffActor | undefined> {
    const [row] = await tx.query<{ linkedUserId: string | null; isSuperAdminFlag: boolean; roles: StaffRole[] }[]>(
      `SELECT u.linked_user_id AS "linkedUserId", u.is_super_admin AS "isSuperAdminFlag",
              coalesce(json_agg(json_build_object(
                'id', r.id, 'slug', r.slug, 'isSystem', r.is_system,
                'permissions', ARRAY(SELECT p.permission FROM staff_role_permissions p WHERE p.role_id = r.id ORDER BY p.permission),
                'invitableRoleIds', ARRAY(SELECT ab.role_id FROM staff_role_assignable_by ab WHERE ab.assigner_role_id = r.id ORDER BY ab.role_id)
              ) ORDER BY r.slug) FILTER (WHERE r.id IS NOT NULL), '[]') AS roles
       FROM staff_users u
       LEFT JOIN staff_role_assignments a ON a.staff_user_id = u.id
       LEFT JOIN staff_roles r ON r.id = a.role_id
       WHERE u.id = $1 AND u.status = 'active'
       GROUP BY u.id`,
      [staffUserId],
    );
    if (!row) return undefined;
    // On drift between the flag and the role, super_admin grants nothing (fail closed), as in the guard
    const roles = row.roles.filter((r) => r.slug !== SUPER_ADMIN_ROLE_SLUG || row.isSuperAdminFlag);
    return {
      staffUserId,
      linkedUserId: row.linkedUserId,
      isSuperAdmin: roles.some((r) => r.slug === SUPER_ADMIN_ROLE_SLUG),
      roles,
      permissions: [...new Set(roles.flatMap((r) => r.permissions))],
    };
  }

  // id null = every role, the fixed one first
  details(db: EntityManager, id: string | null): Promise<StaffRoleDetail[]> {
    return db.query<StaffRoleDetail[]>(
      `SELECT r.id, r.slug, r.name, r.description, r.is_system AS "isSystem", ${ARRAYS},
              (SELECT count(*)::int FROM staff_role_assignments a WHERE a.role_id = r.id) AS "assignedStaffCount",
              ${iso('r.created_at')} AS "createdAt", ${iso('r.updated_at')} AS "updatedAt"
       FROM staff_roles r WHERE $1::uuid IS NULL OR r.id = $1
       ORDER BY r.is_system DESC, r.slug COLLATE "C"`,
      [id],
    );
  }

  async snapshot(tx: EntityManager, id: string): Promise<StaffRoleSnapshot | undefined> {
    const [row] = await tx.query<StaffRoleSnapshot[]>(
      `SELECT r.id, r.slug, r.name, r.description, r.is_system AS "isSystem", ${ARRAYS},
              ARRAY(SELECT ab.role_id::text FROM staff_role_assignable_by ab WHERE ab.assigner_role_id = r.id ORDER BY 1) AS "invitableRoleIds"
       FROM staff_roles r WHERE r.id = $1`,
      [id],
    );
    return row;
  }

  // Level 2, one statement in id order: two writers locking overlapping sets (A edits B's row, B edits A's) queue
  // instead of deadlocking. Returns the rows that exist.
  lock(tx: EntityManager, ids: string[], mode: 'UPDATE' | 'SHARE'): Promise<{ id: string; isSystem: boolean }[]> {
    return tx.query(`SELECT id, is_system AS "isSystem" FROM staff_roles WHERE id = ANY($1::uuid[]) ORDER BY id FOR ${mode}`, [ids]);
  }

  // Level 3, one statement in key order: the role's inbound delegations, and the outbound ones of the role and of the
  // actor's roles. Two deletes cascading through each other's rows queue instead of deadlocking, and no other write
  // changes what canManageRole and the audit snapshots read here before this commits.
  async lockDelegations(tx: EntityManager, roleId: string, assignerRoleIds: readonly string[]): Promise<void> {
    await tx.query(
      `SELECT 1 FROM staff_role_assignable_by WHERE role_id = $1 OR assigner_role_id = ANY($2::uuid[])
       ORDER BY role_id, assigner_role_id FOR UPDATE`,
      [roleId, assignerRoleIds],
    );
  }

  // A plain read: no lock, so it adds nothing to the lock order
  async slugTaken(tx: EntityManager, slug: string, excludeId: string): Promise<boolean> {
    return (await tx.query<unknown[]>('SELECT 1 FROM staff_roles WHERE slug = $1 AND id <> $2', [slug, excludeId])).length > 0;
  }

  async insert(tx: EntityManager, role: { slug: string; name: string; description: string }): Promise<string> {
    const [{ id }] = await tx.query<{ id: string }[]>(`INSERT INTO staff_roles (slug, name, description) VALUES ($1, $2, $3) RETURNING id`, [
      role.slug,
      role.name,
      role.description,
    ]);
    return id;
  }

  async update(tx: EntityManager, id: string, role: { slug?: string; name?: string; description?: string }): Promise<void> {
    await tx.query(
      `UPDATE staff_roles SET slug = coalesce($2, slug), name = coalesce($3, name), description = coalesce($4, description), updated_at = now()
       WHERE id = $1`,
      [id, role.slug ?? null, role.name ?? null, role.description ?? null],
    );
  }

  async setPermissions(tx: EntityManager, id: string, permissions: readonly AdminPermission[]): Promise<void> {
    await tx.query('DELETE FROM staff_role_permissions WHERE role_id = $1', [id]);
    await tx.query('INSERT INTO staff_role_permissions (role_id, permission) SELECT $1, unnest($2::text[])', [id, permissions]);
  }

  async setAssignableBy(tx: EntityManager, id: string, assignerRoleIds: readonly string[]): Promise<void> {
    await tx.query('DELETE FROM staff_role_assignable_by WHERE role_id = $1', [id]);
    await tx.query('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) SELECT $1, unnest($2::uuid[])', [id, assignerRoleIds]);
  }

  async delete(tx: EntityManager, id: string): Promise<void> {
    await tx.query('DELETE FROM staff_roles WHERE id = $1', [id]);
  }
}
