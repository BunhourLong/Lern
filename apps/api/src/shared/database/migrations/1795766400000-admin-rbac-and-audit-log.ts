import type { MigrationInterface, QueryRunner } from 'typeorm';

// Admin RBAC (M7.A2a, docs/admin-panel.md §2–§3): roles are rows with a fixed permission list, super_admin is the one
// system role and nothing edits it, and every admin action lands in an append-only audit log.
// The lists are frozen here (not imported from contracts): this migration must keep meaning what it meant when it ran.
const PERMISSIONS = [
  'drivers.view', 'drivers.verify', 'drivers.suspend', 'drivers.unsuspend', 'drivers.ban', 'verification.media.view',
  'users.view', 'users.phone.reveal', 'users.force_logout', 'users.note', 'rides.view', 'rides.trip_points.view',
  'rides.flags.resolve', 'disputes.view', 'disputes.resolve', 'live.map.view', 'ratecards.view', 'ratecards.edit',
  'surge.view', 'surge.edit', 'app_config.edit', 'ledger.view', 'ledger.adjust', 'staff.view', 'staff.invite',
  'staff.manage', 'roles.manage', 'audit.view', 'audit.export',
];
// Constants only, never input
// Not blank as JS trim() sees it (Postgres \s misses NBSP, NNBSP and the BOM), so the CHECKs agree with the Zod schemas
const NON_BLANK_RE = String.raw`[^\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`;
const IN_PERMISSIONS = `IN (${PERMISSIONS.map((p) => `'${p}'`).join(', ')})`;

// Least privilege per docs/admin-panel.md §2
const STARTER_ROLES: { slug: string; name: string; description: string; permissions: string[] }[] = [
  { slug: 'super_admin', name: 'Super admin', description: 'Everything, including staff accounts, roles and permissions', permissions: PERMISSIONS },
  {
    slug: 'ops_admin',
    name: 'Operations',
    description: 'Drivers (verify, suspend, ban), rides, flags, disputes, force logout, live map',
    permissions: [
      'drivers.view', 'drivers.verify', 'drivers.suspend', 'drivers.unsuspend', 'drivers.ban', 'verification.media.view',
      'users.view', 'users.phone.reveal', 'users.force_logout', 'users.note', 'rides.view', 'rides.trip_points.view',
      'rides.flags.resolve', 'disputes.view', 'disputes.resolve', 'live.map.view',
    ],
  },
  {
    slug: 'customer_service',
    name: 'Customer service',
    description: 'Users and rides of the last 90 days, masked phones, notes, disputes, phone reveal with a reason',
    permissions: ['users.view', 'users.phone.reveal', 'users.note', 'rides.view', 'disputes.view', 'disputes.resolve'],
  },
  {
    slug: 'onboarding',
    name: 'Onboarding',
    description: 'Driver review queue, and inviting staff into the roles delegated to it',
    permissions: ['drivers.view', 'drivers.verify', 'verification.media.view', 'staff.view', 'staff.invite'],
  },
  {
    slug: 'finance',
    name: 'Finance',
    description: 'Ledger, driver debt, earnings, rate cards (view)',
    permissions: ['drivers.view', 'rides.view', 'ratecards.view', 'surge.view', 'ledger.view'],
  },
  {
    slug: 'auditor',
    name: 'Auditor',
    description: 'Read-only, without media or full phone numbers, plus the audit log',
    permissions: [
      'drivers.view', 'users.view', 'rides.view', 'rides.trip_points.view', 'disputes.view', 'live.map.view',
      'ratecards.view', 'surge.view', 'ledger.view', 'staff.view', 'audit.view',
    ],
  },
];

export class AdminRbacAndAuditLog1795766400000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    // A staff member's own rider/driver account, for the self-action rule
    await q.query('ALTER TABLE staff_users ADD COLUMN linked_user_id uuid REFERENCES users (id) ON DELETE RESTRICT');
    await q.query('CREATE UNIQUE INDEX staff_users_linked_user_id_idx ON staff_users (linked_user_id) WHERE linked_user_id IS NOT NULL');

    await q.query(`
      CREATE TABLE staff_roles (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9_]{1,63}$'),
        name text NOT NULL CHECK (name ~ '${NON_BLANK_RE}'),
        description text NOT NULL DEFAULT '',
        is_system boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK ((slug = 'super_admin') = is_system)
      )`);
    await q.query(`
      CREATE FUNCTION staff_roles_system_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'system role % is immutable', OLD.slug;
      END $$`);
    await q.query(`
      CREATE TRIGGER staff_roles_system_immutable BEFORE UPDATE OR DELETE ON staff_roles
      FOR EACH ROW WHEN (OLD.is_system) EXECUTE FUNCTION staff_roles_system_immutable()`);

    await q.query(`
      CREATE TABLE staff_role_permissions (
        role_id uuid NOT NULL REFERENCES staff_roles (id) ON DELETE CASCADE,
        permission text NOT NULL CHECK (permission ${IN_PERMISSIONS}),
        PRIMARY KEY (role_id, permission)
      )`);
    await q.query(`
      CREATE TABLE staff_role_assignable_by (
        role_id uuid NOT NULL REFERENCES staff_roles (id) ON DELETE CASCADE,
        assigner_role_id uuid NOT NULL REFERENCES staff_roles (id) ON DELETE CASCADE,
        PRIMARY KEY (role_id, assigner_role_id)
      )`);
    await q.query('CREATE INDEX staff_role_assignable_by_assigner_idx ON staff_role_assignable_by (assigner_role_id)');

    for (const r of STARTER_ROLES) {
      await q.query(
        `WITH role AS (INSERT INTO staff_roles (slug, name, description, is_system) VALUES ($1, $2, $3, $1 = 'super_admin') RETURNING id)
         INSERT INTO staff_role_permissions (role_id, permission) SELECT role.id, unnest($4::text[]) FROM role`,
        [r.slug, r.name, r.description, r.permissions],
      );
    }
    // Rows pointing at a system role (super_admin) are fixed: its permissions, who may assign it (no one: it is
    // granted only by the CLI) and invites into it. assignable_by is seeded empty: fail closed until delegated.
    await q.query(`
      CREATE FUNCTION staff_system_role_rows_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          IF EXISTS (SELECT 1 FROM staff_roles WHERE id = NEW.role_id AND is_system) THEN
            RAISE EXCEPTION '%: a system role is immutable', TG_TABLE_NAME;
          END IF;
        END IF;
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          IF EXISTS (SELECT 1 FROM staff_roles WHERE id = OLD.role_id AND is_system) THEN
            RAISE EXCEPTION '%: a system role is immutable', TG_TABLE_NAME;
          END IF;
        END IF;
        RETURN COALESCE(NEW, OLD);
      END $$`);
    for (const t of ['staff_role_permissions', 'staff_role_assignable_by']) {
      await q.query(`CREATE TRIGGER ${t}_system_role_fixed BEFORE INSERT OR UPDATE OR DELETE ON ${t}
                     FOR EACH ROW EXECUTE FUNCTION staff_system_role_rows_fixed()`);
    }

    // RESTRICT: staff are disabled, never deleted; a role still held can't go
    await q.query(`
      CREATE TABLE staff_role_assignments (
        staff_user_id uuid NOT NULL REFERENCES staff_users (id) ON DELETE RESTRICT,
        role_id uuid NOT NULL REFERENCES staff_roles (id) ON DELETE RESTRICT,
        assigned_by uuid REFERENCES staff_users (id) ON DELETE RESTRICT,
        assigned_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (staff_user_id, role_id)
      )`);
    await q.query('CREATE INDEX staff_role_assignments_role_idx ON staff_role_assignments (role_id)');
    await q.query(`
      INSERT INTO staff_role_assignments (staff_user_id, role_id)
      SELECT u.id, r.id FROM staff_users u, staff_roles r WHERE u.is_super_admin AND r.slug = 'super_admin'`);
    // staff_users.is_super_admin and holding the super_admin role must agree at every commit, whichever table changed:
    // checked at commit (deferred) so promotion and demotion are one transaction touching both, and under the staff
    // row's lock so two transactions can't each pass the check and commit a mismatch together
    await q.query(`
      CREATE FUNCTION staff_super_admin_sync() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        uids uuid[] := '{}';
        uid uuid;
        flag boolean;
      BEGIN
        IF TG_TABLE_NAME = 'staff_users' THEN
          uids := ARRAY[NEW.id];
          -- A renamed id would otherwise take its old row's check with it
          IF TG_OP = 'UPDATE' AND OLD.id IS DISTINCT FROM NEW.id THEN
            uids := uids || OLD.id;
          END IF;
        ELSE
          -- Other roles' assignments don't lock staff_users
          IF TG_OP IN ('INSERT', 'UPDATE') THEN
            IF EXISTS (SELECT 1 FROM staff_roles WHERE id = NEW.role_id AND slug = 'super_admin') THEN
              uids := uids || NEW.staff_user_id;
            END IF;
          END IF;
          IF TG_OP IN ('UPDATE', 'DELETE') THEN
            IF EXISTS (SELECT 1 FROM staff_roles WHERE id = OLD.role_id AND slug = 'super_admin') THEN
              uids := uids || OLD.staff_user_id;
            END IF;
          END IF;
        END IF;
        -- Locks in one order everywhere, and NO KEY UPDATE: it serialises against flag changes and FOR SHARE readers but not
        -- against the FOR KEY SHARE an FK check (assigned_by) holds, which would deadlock crossed promotions
        SELECT ARRAY(SELECT DISTINCT u FROM unnest(uids) AS u ORDER BY u) INTO uids;
        FOREACH uid IN ARRAY uids LOOP
          SELECT is_super_admin INTO flag FROM staff_users WHERE id = uid FOR NO KEY UPDATE;
          CONTINUE WHEN NOT FOUND;
          IF flag IS DISTINCT FROM EXISTS (SELECT 1 FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id
                                           WHERE a.staff_user_id = uid AND r.slug = 'super_admin') THEN
            RAISE EXCEPTION 'staff_users.is_super_admin must match super_admin role assignment';
          END IF;
        END LOOP;
        RETURN NULL;
      END $$`);
    await q.query(`
      CREATE CONSTRAINT TRIGGER staff_users_super_admin_sync AFTER INSERT OR UPDATE OF id, is_super_admin ON staff_users
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION staff_super_admin_sync()`);
    await q.query(`
      CREATE CONSTRAINT TRIGGER staff_role_assignments_super_admin_sync AFTER INSERT OR UPDATE OR DELETE ON staff_role_assignments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION staff_super_admin_sync()`);

    // TRUNCATE skips row triggers: it would wipe super_admin's permissions or every assignment in one statement
    await q.query(`
      CREATE FUNCTION staff_rbac_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% cannot be truncated', TG_TABLE_NAME;
      END $$`);
    for (const t of ['staff_roles', 'staff_role_permissions', 'staff_role_assignments']) {
      await q.query(`CREATE TRIGGER ${t}_no_truncate BEFORE TRUNCATE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION staff_rbac_no_truncate()`);
    }

    // token_hash is sha256 of the invite link's secret
    await q.query(`
      CREATE TABLE staff_invites (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text NOT NULL CHECK (email = lower(btrim(email)) AND email ~ '^${NON_BLANK_RE}+$'),
        display_name text NOT NULL CHECK (display_name ~ '${NON_BLANK_RE}'),
        role_id uuid NOT NULL REFERENCES staff_roles (id) ON DELETE RESTRICT,
        token_hash text NOT NULL UNIQUE,
        invited_by uuid NOT NULL REFERENCES staff_users (id) ON DELETE RESTRICT,
        expires_at timestamptz NOT NULL,
        accepted_at timestamptz,
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        CHECK (NOT (accepted_at IS NOT NULL AND revoked_at IS NOT NULL)),
        CHECK (expires_at > created_at)
      )`);
    await q.query(
      'CREATE UNIQUE INDEX staff_invites_open_email_idx ON staff_invites (lower(email)) WHERE accepted_at IS NULL AND revoked_at IS NULL',
    );
    await q.query(`CREATE TRIGGER staff_invites_system_role_fixed BEFORE INSERT OR UPDATE ON staff_invites
                   FOR EACH ROW EXECUTE FUNCTION staff_system_role_rows_fixed()`);

    await q.query(`
      CREATE TABLE admin_audit_log (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        staff_user_id uuid NOT NULL REFERENCES staff_users (id) ON DELETE RESTRICT,
        action text NOT NULL CHECK (action ~ '${NON_BLANK_RE}'),
        permission text NOT NULL CHECK (permission ${IN_PERMISSIONS}),
        target_type text NOT NULL CHECK (target_type ~ '${NON_BLANK_RE}'),
        target_id text NOT NULL CHECK (target_id ~ '${NON_BLANK_RE}'),
        reason text CHECK (reason IS NULL OR reason ~ '${NON_BLANK_RE}'),
        ip text CHECK (ip IS NULL OR ip ~ '${NON_BLANK_RE}'),
        before jsonb,
        after jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT admin_audit_log_reason_required CHECK (
          permission NOT IN ('drivers.ban', 'ledger.adjust', 'users.phone.reveal', 'roles.manage')
          OR (reason IS NOT NULL AND reason ~ '${NON_BLANK_RE}'))
      )`);
    await q.query('CREATE INDEX admin_audit_log_created_idx ON admin_audit_log (created_at DESC, id DESC)');
    await q.query('CREATE INDEX admin_audit_log_staff_idx ON admin_audit_log (staff_user_id, created_at DESC, id DESC)');
    await q.query('CREATE INDEX admin_audit_log_target_idx ON admin_audit_log (target_type, target_id, created_at DESC, id DESC)');
    await q.query('CREATE INDEX admin_audit_log_action_idx ON admin_audit_log (action, created_at DESC, id DESC)');
    // Per statement, so even a 0-row UPDATE/DELETE fails loudly. TRUNCATE and DROP stay possible (tests, down()).
    await q.query(`
      CREATE FUNCTION admin_audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'admin_audit_log is append-only';
      END $$`);
    await q.query(`
      CREATE TRIGGER admin_audit_log_append_only BEFORE UPDATE OR DELETE ON admin_audit_log
      FOR EACH STATEMENT EXECUTE FUNCTION admin_audit_log_append_only()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE admin_audit_log');
    await q.query('DROP FUNCTION admin_audit_log_append_only()');
    await q.query('DROP TABLE staff_invites');
    await q.query('DROP TRIGGER staff_users_super_admin_sync ON staff_users');
    await q.query('DROP TABLE staff_role_assignments');
    await q.query('DROP FUNCTION staff_super_admin_sync()');
    await q.query('DROP TABLE staff_role_assignable_by');
    await q.query('DROP TABLE staff_role_permissions');
    await q.query('DROP FUNCTION staff_system_role_rows_fixed()');
    await q.query('DROP TABLE staff_roles');
    await q.query('DROP FUNCTION staff_roles_system_immutable()');
    await q.query('DROP FUNCTION staff_rbac_no_truncate()');
    await q.query('ALTER TABLE staff_users DROP COLUMN linked_user_id'); // drops its index too
  }
}
