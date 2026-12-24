import { ADMIN_PERMISSIONS } from '@lern/contracts';
import { Client } from 'pg';
import { createDataSource } from '../src/shared/database/database';
import { requireEnv } from './env';

// A fresh database built from template1, which (unlike the image's default db) has no PostGIS,
// so this proves the migrations themselves create everything and can undo it.
const DB = 'migrations_roundtrip';

async function admin<T>(fn: (pg: Client) => Promise<T>): Promise<T> {
  const pg = new Client({ connectionString: requireEnv('DATABASE_URL') });
  await pg.connect();
  try {
    return await fn(pg);
  } finally {
    await pg.end();
  }
}

it('runs every migration up, down and up again', async () => {
  await admin((pg) => pg.query(`DROP DATABASE IF EXISTS ${DB}`).then(() => pg.query(`CREATE DATABASE ${DB}`)));
  const url = new URL(requireEnv('DATABASE_URL'));
  url.pathname = `/${DB}`;
  const ds = await createDataSource(url.toString()).initialize();
  const hasPostgis = async () =>
    (await ds.query<unknown[]>(`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`)).length === 1;
  const tables = async () =>
    (await ds.query<{ t: string }[]>(`SELECT to_regclass(t)::text AS t FROM unnest($1::text[]) t`, [['users', 'refresh_tokens', 'user_roles', 'drivers', 'quotes', 'rides', 'idempotency_keys', 'ride_events', 'trip_points', 'outbox_events', 'ride_offers', 'driver_availability_events', 'device_tokens', 'rate_cards', 'driver_ledger_entries', 'ratings', 'staff_users', 'staff_credentials', 'staff_sessions', 'staff_roles', 'staff_role_permissions', 'staff_role_assignable_by', 'staff_role_assignments', 'staff_invites', 'admin_audit_log', 'driver_verifications', 'verification_media', 'user_notes', 'ride_disputes']]))
      .map((r) => r.t)
      .filter(Boolean);

  try {
    expect(ds.migrations.length).toBeGreaterThan(0);

    await ds.runMigrations();
    expect(await hasPostgis()).toBe(true);
    expect(await tables()).toEqual(['users', 'refresh_tokens', 'user_roles', 'drivers', 'quotes', 'rides', 'idempotency_keys', 'ride_events', 'trip_points', 'outbox_events', 'ride_offers', 'driver_availability_events', 'device_tokens', 'rate_cards', 'driver_ledger_entries', 'ratings', 'staff_users', 'staff_credentials', 'staff_sessions', 'staff_roles', 'staff_role_permissions', 'staff_role_assignable_by', 'staff_role_assignments', 'staff_invites', 'admin_audit_log', 'driver_verifications', 'verification_media', 'user_notes', 'ride_disputes']);

    for (let i = 0; i < ds.migrations.length; i++) await ds.undoLastMigration();
    expect(await hasPostgis()).toBe(false);
    expect(await tables()).toEqual([]);

    await ds.runMigrations();
    expect(await hasPostgis()).toBe(true);
    expect(await ds.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'ride_events' AND column_name = 'staff_actor_id'`))
      .toEqual([{ column_name: 'staff_actor_id' }]);
    expect(await ds.showMigrations()).toBe(false); // nothing pending

    // Admin RBAC (M7.A2a): six least-privilege starter roles, super_admin fixed, invites, append-only audit log
    const sorted = (a: readonly string[]) => [...a].sort();
    expect(
      await ds.query(
        `SELECT r.slug, r.is_system, array_agg(p.permission ORDER BY p.permission COLLATE "C") AS perms
         FROM staff_roles r JOIN staff_role_permissions p ON p.role_id = r.id GROUP BY r.id ORDER BY r.slug COLLATE "C"`,
      ),
    ).toEqual([
      {
        slug: 'auditor',
        is_system: false,
        perms: sorted(['drivers.view', 'users.view', 'rides.view', 'rides.trip_points.view', 'disputes.view', 'live.map.view', 'ratecards.view', 'surge.view', 'ledger.view', 'staff.view', 'audit.view']),
      },
      { slug: 'customer_service', is_system: false, perms: sorted(['users.view', 'users.phone.reveal', 'users.note', 'rides.view', 'disputes.view', 'disputes.resolve']) },
      { slug: 'finance', is_system: false, perms: sorted(['drivers.view', 'rides.view', 'ratecards.view', 'surge.view', 'ledger.view']) },
      { slug: 'onboarding', is_system: false, perms: sorted(['drivers.view', 'drivers.verify', 'verification.media.view', 'staff.view', 'staff.invite']) },
      {
        slug: 'ops_admin',
        is_system: false,
        perms: sorted([
          'drivers.view', 'drivers.verify', 'drivers.suspend', 'drivers.unsuspend', 'drivers.ban', 'verification.media.view', 'users.view',
          'users.phone.reveal', 'users.force_logout', 'users.note', 'rides.view', 'rides.trip_points.view', 'rides.flags.resolve',
          'disputes.view', 'disputes.resolve', 'live.map.view',
        ]),
      },
      { slug: 'super_admin', is_system: true, perms: sorted(ADMIN_PERMISSIONS) },
    ]);
    expect(await ds.query('SELECT count(*)::int AS n FROM staff_role_assignable_by')).toEqual([{ n: 0 }]); // fail closed until delegated
    const roleId = async (slug: string) => (await ds.query<{ id: string }[]>('SELECT id FROM staff_roles WHERE slug = $1', [slug]))[0].id;
    const [saRole, csRole, onbRole] = [await roleId('super_admin'), await roleId('customer_service'), await roleId('onboarding')];
    // super_admin, its permissions, and who may assign it are fixed
    await expect(ds.query(`UPDATE staff_roles SET name = 'Owner' WHERE id = $1`, [saRole])).rejects.toThrow(/immutable/);
    await expect(ds.query('DELETE FROM staff_roles WHERE id = $1', [saRole])).rejects.toThrow(/immutable/);
    await expect(ds.query(`INSERT INTO staff_roles (slug, name, is_system) VALUES ('root', 'Root', true)`)).rejects.toThrow(/check constraint/);
    await expect(ds.query(`DELETE FROM staff_role_permissions WHERE role_id = $1 AND permission = 'audit.export'`, [saRole])).rejects.toThrow(/immutable/);
    await expect(
      ds.query(`UPDATE staff_role_permissions SET role_id = $2 WHERE role_id = $1 AND permission = 'audit.export'`, [saRole, csRole]),
    ).rejects.toThrow(/immutable/);
    await expect(
      ds.query(`UPDATE staff_role_permissions SET role_id = $1 WHERE role_id = $2 AND permission = 'drivers.view'`, [saRole, onbRole]),
    ).rejects.toThrow(/immutable/);
    await expect(ds.query('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2)', [saRole, onbRole])).rejects.toThrow(/immutable/);
    // Other roles are rows the super admin edits
    await ds.query('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2)', [csRole, onbRole]);
    await ds.query(`UPDATE staff_roles SET name = 'Support' WHERE id = $1`, [csRole]);
    const role = `INSERT INTO staff_roles (slug, name) VALUES ($1, $2) RETURNING id`;
    const [{ id: nightRole }] = await ds.query<{ id: string }[]>(role, ['cs_night', 'Night support']);
    await expect(ds.query(role, ['CS', 'Caps'])).rejects.toThrow(/check constraint/);
    await expect(ds.query(role, ['cs_blank', ' '])).rejects.toThrow(/check constraint/);
    await expect(ds.query(role, ['cs_tab', '\t\n'])).rejects.toThrow(/check constraint/);
    // Blank the way JS trim() sees it: BOM and no-break spaces too
    for (const blank of ['\uFEFF', '\u00A0']) await expect(ds.query(role, ['cs_bom', blank])).rejects.toThrow(/check constraint/);
    await expect(ds.query(role, ['cs_night', 'Again'])).rejects.toThrow(/staff_roles_slug_key/);
    await ds.query(`INSERT INTO staff_role_permissions (role_id, permission) VALUES ($1, 'users.view')`, [nightRole]);
    await expect(ds.query(`INSERT INTO staff_role_permissions (role_id, permission) VALUES ($1, 'users.delete')`, [nightRole])).rejects.toThrow(
      /staff_role_permissions_permission_check/,
    );
    await ds.query('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) VALUES ($1, $2)', [onbRole, nightRole]);
    await ds.query('DELETE FROM staff_roles WHERE id = $1', [nightRole]); // its permissions and delegations go with it
    expect(await ds.query('SELECT count(*)::int AS n FROM staff_role_permissions WHERE role_id = $1', [nightRole])).toEqual([{ n: 0 }]);
    expect(await ds.query('SELECT count(*)::int AS n FROM staff_role_assignable_by WHERE assigner_role_id = $1', [nightRole])).toEqual([{ n: 0 }]);

    // is_super_admin and the super_admin role agree at every commit, whichever table a statement touches; held roles and
    // staff can't be deleted
    const staffRow = `INSERT INTO staff_users (email, display_name, is_super_admin) VALUES ($1, 'Staff', $2) RETURNING id`;
    const assign = 'INSERT INTO staff_role_assignments (staff_user_id, role_id, assigned_by) VALUES ($1, $2, $3)';
    const [{ id: plainId }] = await ds.query<{ id: string }[]>(staffRow, ['rbac-plain@lern.example', false]);
    const ownerId = await ds.transaction(async (m) => {
      const [{ id }] = await m.query<{ id: string }[]>(staffRow, ['rbac-owner@lern.example', true]);
      await m.query(assign, [id, saRole, null]);
      return id;
    });
    const drift = /staff_users.is_super_admin must match super_admin role assignment/;
    await expect(ds.query(staffRow, ['rbac-lone-flag@lern.example', true])).rejects.toThrow(drift);
    await expect(ds.query(assign, [plainId, saRole, null])).rejects.toThrow(drift);
    await ds.query(assign, [plainId, csRole, ownerId]);
    await expect(ds.query(assign, [plainId, csRole, ownerId])).rejects.toThrow(/staff_role_assignments_pkey/);
    await expect(ds.query('UPDATE staff_role_assignments SET role_id = $2 WHERE staff_user_id = $1', [plainId, saRole])).rejects.toThrow(drift);
    await expect(ds.query('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [ownerId])).rejects.toThrow(drift);
    await expect(ds.query('UPDATE staff_role_assignments SET role_id = $2 WHERE staff_user_id = $1', [ownerId, csRole])).rejects.toThrow(drift);
    await expect(ds.query('UPDATE staff_users SET is_super_admin = false WHERE id = $1', [ownerId])).rejects.toThrow(drift);
    await expect(ds.query('UPDATE staff_users SET is_super_admin = true WHERE id = $1', [plainId])).rejects.toThrow(drift);
    await expect(ds.query('DELETE FROM staff_roles WHERE id = $1', [csRole])).rejects.toThrow(/staff_role_assignments/);
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [plainId])).rejects.toThrow(/staff_role_assignments/);
    const ownerRoles = () => ds.query('SELECT role_id FROM staff_role_assignments WHERE staff_user_id = $1', [ownerId]);
    await ds.transaction(async (m) => {
      await m.query('UPDATE staff_users SET is_super_admin = false WHERE id = $1', [ownerId]);
      await m.query('DELETE FROM staff_role_assignments WHERE staff_user_id = $1', [ownerId]);
    });
    expect(await ownerRoles()).toEqual([]);
    await ds.transaction(async (m) => {
      await m.query(assign, [ownerId, saRole, null]); // order within the transaction doesn't matter: checked at commit
      await m.query('UPDATE staff_users SET is_super_admin = true WHERE id = $1', [ownerId]);
    });
    expect(await ownerRoles()).toEqual([{ role_id: saRole }]);
    // Renaming the id away doesn't hide a flag without its role from the commit check
    await expect(
      ds.transaction(async (m) => {
        const [{ id }] = await m.query<{ id: string }[]>(staffRow, ['rbac-renamed@lern.example', true]);
        await m.query('UPDATE staff_users SET id = gen_random_uuid() WHERE id = $1', [id]);
      }),
    ).rejects.toThrow(drift);

    // Invites: normalised email, one open invite per email, never into super_admin
    const invite = `INSERT INTO staff_invites (email, display_name, role_id, token_hash, invited_by, expires_at)
                    VALUES ($1, $2, $3, $4, $5, now() + $6::interval) RETURNING id`;
    const [{ id: inviteId }] = await ds.query<{ id: string }[]>(invite, ['new@lern.example', 'New', csRole, 'h1', ownerId, '7 days']);
    await expect(ds.query(invite, ['new@lern.example', 'New', csRole, 'h2', ownerId, '7 days'])).rejects.toThrow(/staff_invites_open_email_idx/);
    await expect(ds.query(invite, ['New2@lern.example', 'New', csRole, 'h3', ownerId, '7 days'])).rejects.toThrow(/check constraint/);
    await expect(ds.query(invite, [' new3@lern.example', 'New', csRole, 'h4', ownerId, '7 days'])).rejects.toThrow(/check constraint/);
    await expect(ds.query(invite, ['new4@lern.example', '  ', csRole, 'h5', ownerId, '7 days'])).rejects.toThrow(/check constraint/);
    await expect(ds.query(invite, ['new4@lern.example', '\t\n', csRole, 'h5', ownerId, '7 days'])).rejects.toThrow(/check constraint/);
    for (const blank of ['\uFEFF', '\u00A0']) {
      await expect(ds.query(invite, ['new4@lern.example', blank, csRole, 'h5', ownerId, '7 days'])).rejects.toThrow(/check constraint/);
      await expect(ds.query(invite, [`new4${blank}@lern.example`, 'New', csRole, 'h5', ownerId, '7 days'])).rejects.toThrow(/check constraint/);
    }
    await expect(ds.query(invite, ['new\t4@lern.example', 'New', csRole, 'h5', ownerId, '7 days'])).rejects.toThrow(/check constraint/);
    await expect(ds.query(invite, ['new5@lern.example', 'New', csRole, 'h6', ownerId, '0 seconds'])).rejects.toThrow(/check constraint/);
    await expect(ds.query(invite, ['new6@lern.example', 'New', csRole, 'h1', ownerId, '7 days'])).rejects.toThrow(/staff_invites_token_hash_key/);
    await expect(ds.query(invite, ['new7@lern.example', 'New', saRole, 'h7', ownerId, '7 days'])).rejects.toThrow(/immutable/);
    await expect(ds.query('UPDATE staff_invites SET role_id = $2 WHERE id = $1', [inviteId, saRole])).rejects.toThrow(/immutable/);
    await expect(ds.query('UPDATE staff_invites SET accepted_at = now(), revoked_at = now() WHERE id = $1', [inviteId])).rejects.toThrow(
      /check constraint/,
    );
    await ds.query('UPDATE staff_invites SET revoked_at = now() WHERE id = $1', [inviteId]);
    await ds.query(invite, ['new@lern.example', 'New', csRole, 'h8', ownerId, '7 days']); // the closed one no longer blocks

    // A staff member's own app account: one staff member each, and it can't be deleted from under them
    const [{ id: linkedId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000015']);
    await ds.query('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [plainId, linkedId]);
    await expect(ds.query('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [ownerId, linkedId])).rejects.toThrow(
      /staff_users_linked_user_id_idx/,
    );
    await expect(
      ds.query('UPDATE staff_users SET linked_user_id = $2 WHERE id = $1', [ownerId, '00000000-0000-4000-8000-000000000000']),
    ).rejects.toThrow(/staff_users_linked_user_id_fkey/);
    await expect(ds.query('DELETE FROM users WHERE id = $1', [linkedId])).rejects.toThrow(/staff_users_linked_user_id_fkey/);

    // Audit log: known permissions only, a written reason for the four sensitive ones, append-only even for 0 rows
    const audit = `INSERT INTO admin_audit_log (staff_user_id, action, permission, target_type, target_id, reason)
                   VALUES ($1, $2, $3, 'driver', 'd1', $4)`;
    await ds.query(audit, [ownerId, 'driver.viewed', 'drivers.view', null]);
    await expect(ds.query(audit, [ownerId, 'driver.deleted', 'drivers.delete', null])).rejects.toThrow(/admin_audit_log_permission_check/);
    await expect(ds.query(audit, [ownerId, ' ', 'drivers.view', null])).rejects.toThrow(/check constraint/);
    await expect(ds.query(audit, [ownerId, '\t\n', 'drivers.view', null])).rejects.toThrow(/check constraint/);
    await expect(ds.query(audit, [ownerId, 'x', 'drivers.view', '\t\n'])).rejects.toThrow(/check constraint/);
    for (const blank of ['\uFEFF', '\u00A0']) {
      await expect(ds.query(audit, [ownerId, blank, 'drivers.view', null])).rejects.toThrow(/check constraint/);
      await expect(ds.query(audit, [ownerId, 'x', 'drivers.view', blank])).rejects.toThrow(/check constraint/);
      await expect(ds.query(audit, [ownerId, 'x', 'drivers.ban', blank])).rejects.toThrow(/check constraint/);
    }
    for (const permission of ['drivers.ban', 'ledger.adjust', 'users.phone.reveal', 'roles.manage']) {
      await expect(ds.query(audit, [ownerId, 'x', permission, null])).rejects.toThrow(/admin_audit_log_reason_required/);
      await expect(ds.query(audit, [ownerId, 'x', permission, ' '])).rejects.toThrow(/check constraint/);
      await expect(ds.query(audit, [ownerId, 'x', permission, '\t\n'])).rejects.toThrow(/check constraint/);
      await ds.query(audit, [ownerId, 'x', permission, 'fraud report #12']);
    }
    await expect(ds.query(`UPDATE admin_audit_log SET reason = 'edited'`)).rejects.toThrow(/admin_audit_log is append-only/);
    await expect(ds.query('DELETE FROM admin_audit_log')).rejects.toThrow(/admin_audit_log is append-only/);
    await expect(ds.query('DELETE FROM admin_audit_log WHERE false')).rejects.toThrow(/admin_audit_log is append-only/);
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [ownerId])).rejects.toThrow(/foreign key constraint/);

    // User notes (M7.A7a1): never blank or over 1000 characters, gone with their user, and they keep their author
    const [{ id: authorId }] = await ds.query<{ id: string }[]>(staffRow, ['notes-author@lern.example', false]);
    const [{ id: notedId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000017']);
    const note = (body: string) => ds.query('INSERT INTO user_notes (user_id, staff_user_id, body) VALUES ($1, $2, $3)', [notedId, authorId, body]);
    for (const bad of ['', ' \t\n', '\uFEFF', '\u00A0', 'x'.repeat(1001)]) await expect(note(bad)).rejects.toThrow(/user_notes_body_check/);
    await note('\u{1F6F5}'.repeat(1000)); // 1000 code points, 2000 UTF-16 units: Zod's limit is never looser
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [authorId])).rejects.toThrow(/user_notes_staff_user_id_fkey/);
    await ds.query('DELETE FROM users WHERE id = $1', [notedId]);
    expect(await ds.query('SELECT count(*)::int AS n FROM user_notes')).toEqual([{ n: 0 }]);
    await ds.query('DELETE FROM staff_users WHERE id = $1', [authorId]);

    // Roles, their permissions and who holds them can't be emptied wholesale (the audit log can, for tests)
    for (const t of ['staff_role_permissions', 'staff_role_assignments', 'staff_roles CASCADE']) {
      await expect(ds.query(`TRUNCATE ${t}`)).rejects.toThrow(/cannot be truncated/);
    }

    // Driver verification attempts (M7.1a): at most one open per driver, known providers and statuses, a manual attempt
    // carries its prompt, and a decision time exactly when decided
    const [{ id: kycUserId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000016']);
    await ds.query(`INSERT INTO drivers (user_id, vehicle_type, plate) VALUES ($1, 'moto', '1A-0002')`, [kycUserId]);
    const attempt = `INSERT INTO driver_verifications (driver_id, provider, status, liveness_prompt, decided_at, expires_at)
                     VALUES ($1, $2, $3, $4, $5, now() + interval '30 minutes') RETURNING id`;
    const prompt = { gesture: 'nod', digits: '0429' };
    await ds.query(attempt, [kycUserId, 'manual', 'pending_capture', prompt, null]);
    await expect(ds.query(attempt, [kycUserId, 'manual', 'submitted', prompt, null])).rejects.toThrow(/driver_verifications_one_open_idx/);
    await expect(ds.query(attempt, [kycUserId, 'manual', 'pending_capture', prompt, null])).rejects.toThrow(/driver_verifications_one_open_idx/);
    await ds.query(attempt, [kycUserId, 'manual', 'expired', prompt, null]); // closed ones don't count
    await ds.query(attempt, [kycUserId, 'manual', 'rejected', prompt, new Date()]);
    await ds.query(attempt, [kycUserId, 'dev', 'approved', null, new Date()]); // only manual needs a prompt
    await expect(ds.query(attempt, [kycUserId, 'manual', 'gone', prompt, null])).rejects.toThrow(/driver_verifications_status_check/);
    await expect(ds.query(attempt, [kycUserId, 'onfido', 'expired', prompt, null])).rejects.toThrow(/driver_verifications_provider_check/);
    await expect(ds.query(attempt, [kycUserId, 'manual', 'expired', null, null])).rejects.toThrow(/driver_verifications_manual_prompt/);
    await expect(ds.query(attempt, [kycUserId, 'manual', 'approved', prompt, null])).rejects.toThrow(/driver_verifications_decided_at/);
    await expect(ds.query(attempt, [kycUserId, 'manual', 'expired', prompt, new Date()])).rejects.toThrow(/driver_verifications_decided_at/);
    await expect(
      ds.query(`UPDATE driver_verifications SET decided_by = $2 WHERE driver_id = $1`, [kycUserId, '00000000-0000-4000-8000-000000000000']),
    ).rejects.toThrow(/driver_verifications_decided_by_fkey/);
    await ds.query(`UPDATE driver_verifications SET provider_session_id = 's1' WHERE driver_id = $1 AND status = 'approved'`, [kycUserId]);
    await expect(
      ds.query(`UPDATE driver_verifications SET provider_session_id = 's1' WHERE driver_id = $1 AND status = 'rejected'`, [kycUserId]),
    ).rejects.toThrow(/driver_verifications_provider_session_id_key/);
    expect(
      await ds.query<{ indexname: string }[]>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'driver_verifications' ORDER BY indexname`,
      ),
    ).toEqual([
      { indexname: 'driver_verifications_driver_created_idx' },
      { indexname: 'driver_verifications_one_open_idx' },
      { indexname: 'driver_verifications_pkey' },
      { indexname: 'driver_verifications_provider_session_id_key' },
    ]);

    // Verification media (M7.2a): known slots, types, states and reasons; purged exactly when purged_at is set; one active
    // capture per slot; unique object keys; an attempt can't be deleted from under its captures (the rows are the only
    // record of the object keys), and down() refuses while any capture is unpurged
    const [{ id: kycAttempt }] = await ds.query<{ id: string }[]>(
      `SELECT id FROM driver_verifications WHERE driver_id = $1 AND status = 'pending_capture'`,
      [kycUserId],
    );
    const capture = (key: string, slot = 'national_id', type = 'image/jpeg', state = 'active', reason: string | null = null, purgedAt: Date | null = null) =>
      ds.query(
        `INSERT INTO verification_media (attempt_id, slot, object_key, content_type, state, purge_reason, purged_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [kycAttempt, slot, key, type, state, reason, purgedAt],
      );
    await capture('k1');
    await expect(capture('k2')).rejects.toThrow(/verification_media_one_active_idx/);
    await expect(capture('k1', 'driving_licence')).rejects.toThrow(/verification_media_object_key_key/);
    await capture('k3', 'national_id', 'image/png', 'staging'); // only one active per slot is unique
    await capture('k4', 'selfie_video', 'video/quicktime', 'purged', 'replaced', new Date());
    await expect(capture('k5', 'passport')).rejects.toThrow(/verification_media_slot_check/);
    await expect(capture('k5', 'national_id', 'image/svg+xml', 'staging')).rejects.toThrow(/verification_media_content_type_check/);
    await expect(capture('k5', 'national_id', 'image/jpeg', 'gone')).rejects.toThrow(/verification_media_state_check/);
    await expect(capture('k5', 'national_id', 'image/jpeg', 'purge_pending', 'lost')).rejects.toThrow(/verification_media_purge_reason_check/);
    await expect(capture('k5', 'national_id', 'image/jpeg', 'purged', 'orphan')).rejects.toThrow(/verification_media_purged_at/);
    await expect(capture('k5', 'national_id', 'image/jpeg', 'staging', null, new Date())).rejects.toThrow(/verification_media_purged_at/);
    await expect(ds.query('DELETE FROM driver_verifications WHERE id = $1', [kycAttempt])).rejects.toThrow(/verification_media_attempt_id_fkey/);
    expect(
      await ds.query<{ indexname: string }[]>(`SELECT indexname FROM pg_indexes WHERE tablename = 'verification_media' ORDER BY indexname`),
    ).toEqual([
      { indexname: 'verification_media_attempt_idx' },
      { indexname: 'verification_media_object_key_key' },
      { indexname: 'verification_media_one_active_idx' },
      { indexname: 'verification_media_pkey' },
      { indexname: 'verification_media_purge_due_idx' },
    ]);
    // The driver's refusal reason (M7.A5c), up, down and up again over these rows: an old refused row survives with none,
    // the list and the rejected-only rule are the database's, and down refuses once a row has a code
    const setCode = (code: string | null, status = 'rejected') =>
      ds.query('UPDATE driver_verifications SET refusal_reason = $2 WHERE driver_id = $1 AND status = $3', [kycUserId, code, status]);
    const codeColumn = () =>
      ds.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'driver_verifications' AND column_name = 'refusal_reason'`);
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    expect(await codeColumn()).toEqual([]);
    await ds.runMigrations();
    expect(await ds.query(`SELECT refusal_reason FROM driver_verifications WHERE driver_id = $1 AND status = 'rejected'`, [kycUserId])).toEqual([
      { refusal_reason: null },
    ]);
    await expect(setCode('face_mismatch')).rejects.toThrow(/driver_verifications_refusal_reason_check/);
    await expect(setCode('other', 'expired')).rejects.toThrow(/driver_verifications_refusal_reason_rejected/);
    await setCode('selfie_unclear');
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await expect(ds.undoLastMigration()).rejects.toThrow(/refusal reasons/);
    expect(await codeColumn()).toHaveLength(1);
    await setCode(null);
    await ds.undoLastMigration(); // refusal reason, so the next refused down is the purge reasons'
    expect(await codeColumn()).toEqual([]);

    // The decision reasons (M7.2), up, down and up again over these rows: down refuses while a row records one, since
    // the older CHECK can't hold it and rewriting it would falsify the deletion record
    for (const reason of ['approved', 'rejected']) {
      await capture(`k-${reason}`, 'driving_licence', 'image/jpeg', 'purged', reason, new Date());
      await expect(ds.undoLastMigration()).rejects.toThrow(/approved or rejected/);
      await ds.query('DELETE FROM verification_media WHERE object_key = $1', [`k-${reason}`]);
    }
    await ds.undoLastMigration(); // media purge reasons
    await expect(capture('k5', 'driving_licence', 'image/jpeg', 'staging', 'approved')).rejects.toThrow(/verification_media_purge_reason_check/);
    await ds.runMigrations();
    expect(await ds.query(`SELECT count(*)::int AS n FROM verification_media`)).toEqual([{ n: 3 }]);
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons, so the refused down below is the table's
    await expect(ds.undoLastMigration()).rejects.toThrow(/unpurged/);
    expect(await ds.query(`SELECT count(*)::int AS n FROM verification_media`)).toEqual([{ n: 3 }]);
    await ds.query('DELETE FROM verification_media');

    await ds.query('DELETE FROM users WHERE id = $1', [kycUserId]); // the driver row and its attempts go with it
    expect(await ds.query('SELECT count(*)::int AS n FROM driver_verifications')).toEqual([{ n: 0 }]);
    await ds.undoLastMigration(); // verification_media
    expect(await ds.query(`SELECT to_regclass('verification_media')::text AS t`)).toEqual([{ t: null }]);
    await ds.undoLastMigration(); // staff ride attribution
    await ds.undoLastMigration();
    expect(await ds.query(`SELECT to_regclass('driver_verifications')::text AS t`)).toEqual([{ t: null }]);

    // Backfill: undone, then redone over staff that predate it; only is_super_admin ones get super_admin. Left undone,
    // so the staff-auth checks below start from their own migration.
    await ds.undoLastMigration();
    expect(await ds.query(`SELECT to_regclass('staff_roles')::text AS t, to_regclass('admin_audit_log')::text AS a`)).toEqual([{ t: null, a: null }]);
    expect(
      await ds.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'staff_users' AND column_name = 'linked_user_id'`),
    ).toEqual([{ n: 0 }]);
    const [{ id: oldOwner }] = await ds.query<{ id: string }[]>(staffRow, ['rbac-old-owner@lern.example', true]);
    const [{ id: oldPlain }] = await ds.query<{ id: string }[]>(staffRow, ['rbac-old-plain@lern.example', false]);
    await ds.runMigrations();
    expect(
      await ds.query(
        `SELECT a.staff_user_id, r.slug FROM staff_role_assignments a JOIN staff_roles r ON r.id = a.role_id
         WHERE a.staff_user_id = ANY($1::uuid[]) ORDER BY a.staff_user_id`,
        [[oldOwner, oldPlain, ownerId, plainId]],
      ),
    ).toEqual([
      { staff_user_id: ownerId, slug: 'super_admin' },
      { staff_user_id: oldOwner, slug: 'super_admin' },
    ].sort((a, b) => (a.staff_user_id < b.staff_user_id ? -1 : 1)));
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration(); // verification_media
    await ds.undoLastMigration(); // staff ride attribution
    await ds.undoLastMigration(); // driver_verifications, redone by the runMigrations() above
    await ds.undoLastMigration();

    // Staff auth (M7.A1a): app users lose the admin role, staff get their own tables
    const [{ id: roleUserId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000014']);
    await expect(ds.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'admin')`, [roleUserId])).rejects.toThrow(/user_roles_role_check/);
    const staff = `INSERT INTO staff_users (email, display_name) VALUES ($1, 'Ops') RETURNING id`;
    const [{ id: staffId }] = await ds.query<{ id: string }[]>(staff, ['ops@lern.example']);
    await expect(ds.query(staff, ['Ops@lern.example'])).rejects.toThrow(/check constraint/); // not normalised
    await expect(ds.query(staff, [' ops2@lern.example'])).rejects.toThrow(/check constraint/);
    await expect(ds.query(staff, [''])).rejects.toThrow(/check constraint/);
    await expect(ds.query(staff, ['ops@lern.example'])).rejects.toThrow(/staff_users_email_lower_idx/);
    await expect(ds.query(`INSERT INTO staff_users (email, display_name) VALUES ('blank@lern.example', '  ')`)).rejects.toThrow(/check constraint/);
    await expect(ds.query(`UPDATE staff_users SET status = 'disabled' WHERE id = $1`, [staffId])).rejects.toThrow(/check constraint/);
    await expect(ds.query(`UPDATE staff_users SET disabled_at = now() WHERE id = $1`, [staffId])).rejects.toThrow(/check constraint/);
    await expect(ds.query(`UPDATE staff_users SET status = 'gone', disabled_at = now() WHERE id = $1`, [staffId])).rejects.toThrow(/check constraint/);
    await ds.query(`UPDATE staff_users SET status = 'disabled', disabled_at = now() WHERE id = $1`, [staffId]);
    await ds.query(`INSERT INTO staff_credentials (staff_user_id, password_hash) VALUES ($1, 'h')`, [staffId]);
    await expect(ds.query(`UPDATE staff_credentials SET failed_attempts = -1`)).rejects.toThrow(/check constraint/);
    await ds.query(`INSERT INTO staff_sessions (staff_user_id, token_hash, csrf_token, expires_at) VALUES ($1, 't', 'c', now())`, [staffId]);
    await expect(
      ds.query(`INSERT INTO staff_sessions (staff_user_id, token_hash, csrf_token, expires_at) VALUES ($1, 't', 'c', now())`, [staffId]),
    ).rejects.toThrow(/unique constraint/);
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [staffId])).rejects.toThrow(/staff_credentials/);
    await ds.query('DELETE FROM staff_credentials');
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [staffId])).rejects.toThrow(/staff_sessions/);
    // Undone: the staff tables go and user_roles takes 'admin' again. Redone with an 'admin' row present, the up fails its
    // CHECK loudly and keeps the row (one transaction). The row then goes; the migration stays undone so the history
    // indexes are the newest one for the checks after this.
    const staffTables = () =>
      ds.query(`SELECT to_regclass(t)::text AS t FROM unnest($1::text[]) t`, [['staff_users', 'staff_credentials', 'staff_sessions']]);
    await ds.undoLastMigration();
    expect(await staffTables()).toEqual([{ t: null }, { t: null }, { t: null }]);
    await ds.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'admin')`, [roleUserId]);
    await expect(ds.runMigrations()).rejects.toThrow(/user_roles_role_check/);
    expect(await ds.query(`SELECT role FROM user_roles WHERE user_id = $1`, [roleUserId])).toEqual([{ role: 'admin' }]);
    expect(await staffTables()).toEqual([{ t: null }, { t: null }, { t: null }]);
    await ds.query('DELETE FROM users WHERE id = $1', [roleUserId]);

    // The history indexes (M6.11) are the newest migration: undo it, and both are gone. Then the ratings table (M6.10),
    // left undone so the next check's undo reaches the ledger index; the runMigrations() after that check puts all back.
    const historyIndexes = async () =>
      ds.query<{ indexname: string }[]>(
        `SELECT indexname FROM pg_indexes WHERE indexname IN ('rides_rider_history_idx', 'rides_driver_history_idx') ORDER BY indexname`,
      );
    expect(await historyIndexes()).toEqual([{ indexname: 'rides_driver_history_idx' }, { indexname: 'rides_rider_history_idx' }]);
    await ds.undoLastMigration();
    expect(await historyIndexes()).toEqual([]);
    await ds.undoLastMigration();
    expect(await ds.query(`SELECT to_regclass('ratings')::text AS t`)).toEqual([{ t: null }]);

    // The balance SUM reads a driver's entries by driver_id (M6.9); undoing that newest migration drops the index
    const ledgerIndex = async () =>
      ds.query<{ indexdef: string }[]>(`SELECT indexdef FROM pg_indexes WHERE indexname = 'driver_ledger_entries_driver_id_idx'`);
    expect(await ledgerIndex()).toEqual([
      { indexdef: 'CREATE INDEX driver_ledger_entries_driver_id_idx ON public.driver_ledger_entries USING btree (driver_id)' },
    ]);
    await ds.undoLastMigration();
    expect(await ledgerIndex()).toEqual([]);
    await ds.runMigrations();

    // A ride completed before the ledger owes its commission, dated at its completed event; a cancelled one owes
    // nothing. Undo fifteen times: device token sessions, ride disputes, ride flag resolutions, user notes, refusal reason, media purge reasons, verification media, staff ride attribution, driver verifications, RBAC, staff auth, history indexes, ratings, the ledger's driver index, driver_ledger_entries (each new migration adds one undo here).
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    const [{ id: ledgerRiderId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000012']);
    const [{ id: ledgerDriverId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000013']);
    await ds.query(`INSERT INTO drivers (user_id, vehicle_type, plate) VALUES ($1, 'moto', '1A-0001')`, [ledgerDriverId]);
    const endedRide = `WITH q AS (INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency,
                                                      surge_bp, breakdown, rate_card_id, expires_at)
                                  SELECT $1, 'SRID=4326;POINT(104.9 11.5)', 'SRID=4326;POINT(104.8 11.5)', 'moto', 2000, 400, 13000, 'KHR', 10000,
                                         '{"tripMinor": 13000, "surgeMinor": 0, "bookingFeeMinor": 0}', id, now()
                                  FROM rate_cards WHERE vehicle_type = 'moto' LIMIT 1 RETURNING *)
                       INSERT INTO rides (rider_id, driver_id, quote_id, status, version, vehicle_type, pickup, dropoff, fare_minor, currency,
                                          commission_bp, commission_minor, cancel_reason)
                       SELECT rider_id, $2, id, $3, 5, vehicle_type, pickup, dropoff, amount_minor, currency, 1500, 2000, $4 FROM q RETURNING id`;
    const [{ id: completedId }] = await ds.query<{ id: string }[]>(endedRide, [ledgerRiderId, ledgerDriverId, 'completed', null]);
    const [{ id: cancelledId }] = await ds.query<{ id: string }[]>(endedRide, [ledgerRiderId, ledgerDriverId, 'cancelled', 'changed_mind']);
    const event = `INSERT INTO ride_events (ride_id, seq, status, actor, actor_id, created_at) VALUES ($1, 5, $2, $3, $4, $5)`;
    await ds.query(event, [completedId, 'completed', 'driver', ledgerDriverId, '2026-11-01T10:00:00Z']);
    await ds.query(event, [cancelledId, 'cancelled', 'rider', ledgerRiderId, '2026-11-01T11:00:00Z']);
    // A completed ride without its event (none exist; the fallback keeps the backfill from failing on one) is dated at booking
    const [{ id: eventlessId }] = await ds.query<{ id: string }[]>(endedRide, [ledgerRiderId, ledgerDriverId, 'completed', null]);
    await ds.query(`UPDATE rides SET created_at = '2026-11-02T09:00:00Z' WHERE id = $1`, [eventlessId]);
    await ds.runMigrations();
    expect(
      await ds.query('SELECT driver_id, ride_id, kind, amount_minor, currency, created_at FROM driver_ledger_entries ORDER BY created_at'),
    ).toEqual([
      { driver_id: ledgerDriverId, ride_id: completedId, kind: 'commission', amount_minor: '-2000', currency: 'KHR', created_at: new Date('2026-11-01T10:00:00Z') },
      { driver_id: ledgerDriverId, ride_id: eventlessId, kind: 'commission', amount_minor: '-2000', currency: 'KHR', created_at: new Date('2026-11-02T09:00:00Z') },
    ]);
    // Append-only; one entry per ride and kind; a commission never credits the driver; only known kinds
    await expect(ds.query('UPDATE driver_ledger_entries SET amount_minor = 0')).rejects.toThrow(/append-only/);
    await expect(ds.query('DELETE FROM driver_ledger_entries')).rejects.toThrow(/append-only/);
    const entry = `INSERT INTO driver_ledger_entries (driver_id, ride_id, kind, amount_minor, currency) VALUES ($1, $2, $3, $4, 'KHR')`;
    await expect(ds.query(entry, [ledgerDriverId, completedId, 'commission', -2000])).rejects.toThrow(/driver_ledger_entries_ride_id_kind_key/);
    await expect(ds.query(entry, [ledgerDriverId, cancelledId, 'commission', 1])).rejects.toThrow(/driver_ledger_entries_commission_debit/);
    await expect(ds.query(entry, [ledgerDriverId, cancelledId, 'payout', 100])).rejects.toThrow(/driver_ledger_entries_kind_check/);

    // A ride booked before commission snapshots gets 15% of trip + surge from its quote's lines, rounded up once,
    // plus the whole fee: (10100 + 5000) × 15% = 2265 → 2300, + 500. Cards read 1500 bp. Undo sixteen times: device token sessions, ride disputes, ride flag resolutions, user notes, refusal reason, media purge reasons, verification media, staff ride attribution, driver verifications, RBAC, staff auth, history indexes,
    // ratings, the ledger's driver index, driver_ledger_entries, rides_commission (each new migration adds one undo here).
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    const [{ id: cutRiderId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000004']);
    const [{ id: cutCardId }] = await ds.query<{ id: string }[]>(
      `INSERT INTO rate_cards (vehicle_type, base, per_km, per_min, minimum_fare, booking_fee, active_from)
       VALUES ('bajaj', 3000, 1300, 0, 0, 500, now()) RETURNING id`,
    );
    const [{ id: cutQuoteId }] = await ds.query<{ id: string }[]>(
      `INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency, surge_bp, breakdown,
                           rate_card_id, expires_at)
       VALUES ($1, 'SRID=4326;POINT(104.9 11.5)', 'SRID=4326;POINT(104.8 11.5)', 'bajaj', 5462, 0, 15600, 'KHR', 15000,
               '{"tripMinor": 10100, "surgeMinor": 5000, "bookingFeeMinor": 500}', $2, now()) RETURNING id`,
      [cutRiderId, cutCardId],
    );
    const [{ id: cutRideId }] = await ds.query<{ id: string }[]>(
      `INSERT INTO rides (rider_id, quote_id, vehicle_type, pickup, dropoff, fare_minor, currency)
       SELECT rider_id, id, vehicle_type, pickup, dropoff, amount_minor, currency FROM quotes WHERE id = $1 RETURNING id`,
      [cutQuoteId],
    );
    await ds.runMigrations();
    expect(await ds.query('SELECT commission_bp, commission_minor FROM rides WHERE id = $1', [cutRideId])).toEqual([
      { commission_bp: 1500, commission_minor: '2800' },
    ]);
    expect(await ds.query('SELECT DISTINCT commission_bp FROM rate_cards')).toEqual([{ commission_bp: 1500 }]);
    // No default: a new card must name its rate. NOT NULL and each CHECK reject a copy of a real row.
    const card = `INSERT INTO rate_cards (vehicle_type, base, per_km, per_min, minimum_fare, booking_fee, active_from, commission_bp)
                  VALUES ('bajaj', 3000, 1300, 0, 0, 500, now() + interval '1 day', $1)`;
    await expect(ds.query(card, [null])).rejects.toThrow(/null value/);
    await expect(ds.query(card, [-1])).rejects.toThrow(/check constraint/);
    await expect(ds.query(card, [10_001])).rejects.toThrow(/check constraint/);
    await expect(
      ds.query(`INSERT INTO rate_cards (vehicle_type, base, per_km, per_min, minimum_fare, booking_fee, active_from)
                VALUES ('bajaj', 3000, 1300, 0, 0, 500, now() + interval '1 day')`),
    ).rejects.toThrow(/null value/);
    // Copies of the ride under a fresh rider and quote (the uniques allow one ride per quote and per active rider)
    const ride = `WITH r AS (INSERT INTO users (phone) VALUES ($1) RETURNING id),
                       q AS (INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency,
                                                 surge_bp, breakdown, rate_card_id, expires_at)
                             SELECT r.id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency, surge_bp, breakdown,
                                    rate_card_id, expires_at FROM quotes, r WHERE quotes.id = $2 RETURNING *)
                  INSERT INTO rides (rider_id, quote_id, vehicle_type, pickup, dropoff, fare_minor, currency, commission_bp, commission_minor)
                  SELECT rider_id, id, vehicle_type, pickup, dropoff, amount_minor, currency, $3, $4 FROM q`;
    await expect(ds.query(ride, ['+85510000005', cutQuoteId, 1500, 2800])).resolves.toBeDefined();
    await expect(ds.query(ride, ['+85510000006', cutQuoteId, null, 2800])).rejects.toThrow(/null value/);
    await expect(ds.query(ride, ['+85510000007', cutQuoteId, 1500, null])).rejects.toThrow(/null value/);
    await expect(ds.query(ride, ['+85510000008', cutQuoteId, -1, 2800])).rejects.toThrow(/check constraint/);
    await expect(ds.query(ride, ['+85510000009', cutQuoteId, 10_001, 2800])).rejects.toThrow(/check constraint/);
    await expect(ds.query(ride, ['+85510000010', cutQuoteId, 1500, -100])).rejects.toThrow(/check constraint/);
    await expect(ds.query(ride, ['+85510000011', cutQuoteId, 1500, 15_700])).rejects.toThrow(/check constraint/);

    // A quote priced before surge reads 1.0x and receipt lines from its own card's fee (500 here, so a backfill
    // that ignored the card would show). Undo seventeen times: device token sessions, ride disputes, ride flag resolutions, user notes, refusal reason, media purge reasons, verification media, staff ride attribution, driver verifications, RBAC, staff auth, history indexes, ratings, the ledger's driver index,
    // driver_ledger_entries, rides_commission, quotes_surge (each new migration adds one undo here).
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    const [{ id: feeRiderId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000003']);
    const [{ id: feeCardId }] = await ds.query<{ id: string }[]>(
      `INSERT INTO rate_cards (vehicle_type, base, per_km, per_min, minimum_fare, booking_fee, active_from)
       VALUES ('remork', 4000, 1500, 0, 0, 500, now()) RETURNING id`,
    );
    const [{ id: feeQuoteId }] = await ds.query<{ id: string }[]>(
      `INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, duration_s, amount_minor, currency, rate_card_id, expires_at)
       VALUES ($1, 'SRID=4326;POINT(104.9 11.5)', 'SRID=4326;POINT(104.8 11.5)', 'remork', 2000, 400, 7500, 'KHR', $2, now()) RETURNING id`,
      [feeRiderId, feeCardId],
    );
    await ds.runMigrations();
    expect(await ds.query('SELECT surge_bp, breakdown FROM quotes WHERE id = $1', [feeQuoteId])).toEqual([
      { surge_bp: 10_000, breakdown: { tripMinor: 7000, surgeMinor: 0, bookingFeeMinor: 500 } },
    ]);

    // A quote priced before rate cards existed points at the seeded card of its vehicle type afterwards, and
    // reads duration 0, the duration it was priced with. Undo twenty times: device token sessions, ride disputes, ride flag resolutions, user notes, refusal reason, media purge reasons, verification media, staff ride attribution, driver verifications, RBAC, staff auth, history indexes, ratings, the ledger's driver index,
    // driver_ledger_entries, rides_commission, quotes_surge, the created_at index, quotes.duration_s, then rate cards (each new migration adds one undo here).
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    const [{ id: riderId }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000002']);
    const [{ id: quoteId }] = await ds.query<{ id: string }[]>(
      `INSERT INTO quotes (rider_id, pickup, dropoff, vehicle_type, distance_m, amount_minor, currency, expires_at)
       VALUES ($1, 'SRID=4326;POINT(104.9 11.5)', 'SRID=4326;POINT(104.8 11.5)', 'moto', 9000, 11000, 'KHR', now()) RETURNING id`,
      [riderId],
    );
    await ds.runMigrations();
    const [moto] = await ds.query<{ id: string }[]>(`SELECT id FROM rate_cards WHERE vehicle_type = 'moto'`);
    expect(await ds.query('SELECT rate_card_id, duration_s, surge_bp, breakdown FROM quotes WHERE id = $1', [quoteId])).toEqual([
      { rate_card_id: moto.id, duration_s: 0, surge_bp: 10_000, breakdown: { tripMinor: 11_000, surgeMinor: 0, bookingFeeMinor: 0 } },
    ]);

    // A phone registered before the locale column existed must read English after the migration.
    // Undo twenty-one times: device token sessions, ride disputes, ride flag resolutions, user notes, refusal reason, media purge reasons, verification media, staff ride attribution, driver verifications, RBAC, staff auth, history indexes, ratings, the ledger's driver index, driver_ledger_entries, rides_commission, quotes_surge,
    // the created_at index, quotes.duration_s, rate cards, then the locale column (each new migration adds one undo here).
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    await ds.undoLastMigration();
    const [{ id }] = await ds.query<{ id: string }[]>('INSERT INTO users (phone) VALUES ($1) RETURNING id', ['+85510000001']);
    await ds.query('INSERT INTO device_tokens (token, user_id, platform) VALUES ($1, $2, $3)', ['pre-locale-token', id, 'android']);
    await ds.runMigrations();
    expect(await ds.query('SELECT locale FROM device_tokens WHERE token = $1', ['pre-locale-token'])).toEqual([{ locale: 'en' }]);
    // Real rider and driver events from before the migration survive both directions.
    const legacy = () => ds.query('SELECT actor, actor_id FROM ride_events WHERE ride_id = $1', [cancelledId]);
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration(); // verification_media
    await ds.undoLastMigration();
    expect(await legacy()).toEqual([{ actor: 'rider', actor_id: ledgerRiderId }]);
    await ds.runMigrations();
    expect(await legacy()).toEqual([{ actor: 'rider', actor_id: ledgerRiderId }]);
    const [{ id: operator }] = await ds.query<{ id: string }[]>(staffRow, ['intervention@lern.example', false]);
    const record = (actor: string, user: string | null, staffId: string | null, status = 'cancelled') => ds.query(
      'INSERT INTO ride_events (ride_id, seq, status, actor, actor_id, staff_actor_id) VALUES ($1, 6, $2, $3, $4, $5)',
      [cancelledId, status, actor, user, staffId],
    );
    for (const invalid of [
      () => record('admin', null, null),
      () => record('admin', ledgerDriverId, operator),
      () => record('admin', null, operator, 'completed'),
      () => record('driver', ledgerDriverId, operator),
      () => record('rider', null, null),
      () => record('system', null, operator),
      () => record('system', ledgerDriverId, null),
      () => record('unknown', ledgerDriverId, null),
    ]) await expect(invalid()).rejects.toThrow(/check constraint/);
    await expect(record('admin', null, ledgerDriverId)).rejects.toThrow(/foreign key/);
    await record('admin', null, operator);
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    await ds.undoLastMigration(); // user notes
    await ds.undoLastMigration(); // refusal reason
    await ds.undoLastMigration(); // media purge reasons
    await ds.undoLastMigration(); // verification_media, so the refused down below is the attribution's
    await expect(ds.undoLastMigration()).rejects.toThrow(/check constraint/);
    expect(await ds.query(`SELECT staff_actor_id FROM ride_events WHERE actor = 'admin'`)).toEqual([{ staff_actor_id: operator }]);
    await ds.runMigrations();
    expect(await ds.showMigrations()).toBe(false); // nothing pending

    // Staff resolve ride flags (M7.A8a1): resolved_by moves from app users to staff. Rows survive both ways, and either
    // direction refuses one it can't map rather than nulling or dropping it
    const flagRows = () => ds.query<unknown[]>('SELECT id, ride_id, reason, created_at, resolved_at, resolved_by FROM ride_flags ORDER BY id');
    const flagged = `INSERT INTO ride_flags (ride_id, reason, resolved_at) VALUES ($1, $2, $3)`;
    await ds.query(flagged, [cancelledId, 'no_heartbeat', null]);
    await ds.query(flagged, [cancelledId, 'over_cap', new Date()]);
    const flagsBefore = await flagRows();
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await ds.undoLastMigration(); // ride flag resolutions
    expect(await flagRows()).toEqual(flagsBefore);
    await ds.query(`UPDATE ride_flags SET resolved_by = $1 WHERE reason = 'over_cap'`, [ledgerRiderId]);
    const appResolved = await flagRows();
    await expect(ds.runMigrations()).rejects.toThrow(/no staff mapping/);
    expect(await flagRows()).toEqual(appResolved);
    await ds.query('UPDATE ride_flags SET resolved_by = NULL');
    await ds.runMigrations();
    expect(await flagRows()).toEqual(flagsBefore);
    expect(
      await ds.query(`SELECT indexname FROM pg_indexes WHERE indexname IN ('ride_flags_ride_idx', 'ride_flags_created_idx') ORDER BY indexname`),
    ).toEqual([{ indexname: 'ride_flags_created_idx' }, { indexname: 'ride_flags_ride_idx' }]);

    const attribute = (reason: string, by: string, why: string | null) =>
      ds.query('UPDATE ride_flags SET resolved_by = $2, resolution_reason = $3 WHERE reason = $1', [reason, by, why]);
    await expect(attribute('over_cap', ledgerRiderId, 'done')).rejects.toThrow(/ride_flags_resolved_by_fkey/);
    await expect(attribute('no_heartbeat', operator, 'done')).rejects.toThrow(/ride_flags_resolution_complete/); // no time
    for (const why of [null, '', '  ', '\u00a0', '\ufeff', 'x'.repeat(1001)]) {
      await expect(attribute('over_cap', operator, why)).rejects.toThrow(/ride_flags_resolution_complete/);
    }
    // A staff member nothing else refers to, so only the flag's foreign key can refuse the delete
    const [{ id: resolver }] = await ds.query<{ id: string }[]>(staffRow, ['resolver@lern.example', false]);
    await attribute('over_cap', resolver, 'x'.repeat(1000));
    const staffResolved = await flagRows();
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes
    await expect(ds.undoLastMigration()).rejects.toThrow(/staff resolutions/);
    expect(await flagRows()).toEqual(staffResolved);
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [resolver])).rejects.toThrow(/ride_flags_resolved_by_fkey/);
    await ds.runMigrations();
    expect(await ds.showMigrations()).toBe(false);

    // Staff open and resolve ride disputes (M7.A8a2): the CHECKs and keys are the database's, and a rollback never
    // deletes a dispute
    const disputeTable = async () => (await ds.query<{ t: string | null }[]>(`SELECT to_regclass('ride_disputes')::text AS t`))[0].t;
    await ds.undoLastMigration(); // device token sessions
    await ds.undoLastMigration(); // ride disputes, empty
    expect(await disputeTable()).toBeNull();
    await ds.runMigrations();
    expect(await disputeTable()).toBe('ride_disputes');
    expect(
      await ds.query(`SELECT indexname FROM pg_indexes WHERE indexname IN ('ride_disputes_ride_idx', 'ride_disputes_created_idx') ORDER BY indexname`),
    ).toEqual([{ indexname: 'ride_disputes_created_idx' }, { indexname: 'ride_disputes_ride_idx' }]);

    // Staff members nothing else refers to, so only the dispute's foreign keys can refuse the delete
    const [{ id: opener }] = await ds.query<{ id: string }[]>(staffRow, ['opener@lern.example', false]);
    const [{ id: settler }] = await ds.query<{ id: string }[]>(staffRow, ['settler@lern.example', false]);
    const openDispute = (by: string, description: string) =>
      ds.query('INSERT INTO ride_disputes (ride_id, opened_by, description) VALUES ($1, $2, $3)', [cancelledId, by, description]);
    const settle = (description: string, at: Date | null, by: string | null, why: string | null) =>
      ds.query('UPDATE ride_disputes SET resolved_at = $2, resolved_by = $3, resolution_reason = $4 WHERE description = $1', [description, at, by, why]);
    const disputeRows = () => ds.query<unknown[]>('SELECT * FROM ride_disputes ORDER BY description');
    for (const blank of ['', '  ', '\u00a0', '\ufeff', 'x'.repeat(1001)]) {
      await expect(openDispute(opener, blank)).rejects.toThrow(/ride_disputes_description_check/);
    }
    await expect(openDispute(ledgerRiderId, 'app user')).rejects.toThrow(/ride_disputes_opened_by_fkey/);
    await expect(
      ds.query(`INSERT INTO ride_disputes (ride_id, opened_by, description) VALUES (gen_random_uuid(), $1, 'no such ride')`, [opener]),
    ).rejects.toThrow(/ride_disputes_ride_id_fkey/);
    await openDispute(opener, 'x'.repeat(1000));
    await openDispute(opener, 'fare was wrong');
    const open = await disputeRows();
    await ds.undoLastMigration(); // device token sessions, so the refused down below is the disputes'
    await expect(ds.undoLastMigration()).rejects.toThrow(/ride_disputes has rows/);
    expect(await disputeRows()).toEqual(open);

    const now = new Date();
    for (const [at, by, why] of [[now, null, null], [null, settler, null], [null, null, 'done'], [now, settler, null], [now, null, 'done'], [null, settler, 'done']] as const) {
      await expect(settle('fare was wrong', at, by, why)).rejects.toThrow(/ride_disputes_resolution_complete/);
    }
    for (const why of ['', '  ', '\u00a0', '\ufeff', 'x'.repeat(1001)]) {
      await expect(settle('fare was wrong', now, settler, why)).rejects.toThrow(/ride_disputes_resolution_complete/);
    }
    await expect(settle('fare was wrong', now, ledgerRiderId, 'done')).rejects.toThrow(/ride_disputes_resolved_by_fkey/);
    await settle('fare was wrong', now, settler, 'x'.repeat(1000));
    const settled = await disputeRows();
    await expect(ds.undoLastMigration()).rejects.toThrow(/ride_disputes has rows/);
    expect(await disputeRows()).toEqual(settled);
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [opener])).rejects.toThrow(/ride_disputes_opened_by_fkey/);
    await expect(ds.query('DELETE FROM staff_users WHERE id = $1', [settler])).rejects.toThrow(/ride_disputes_resolved_by_fkey/);
    await ds.runMigrations();
    expect(await ds.showMigrations()).toBe(false);

    // A phone is bound to its sign-in (M9.21): a row from before survives the up with NULLs, and both directions keep it
    const sessionColumns = () =>
      ds.query<{ column_name: string }[]>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'device_tokens' AND column_name LIKE 'session%' ORDER BY column_name`,
      );
    const sessionIndex = () => ds.query<unknown[]>(`SELECT indexname FROM pg_indexes WHERE indexname = 'device_tokens_session_idx'`);
    const phone = () => ds.query<unknown[]>(`SELECT * FROM device_tokens WHERE token = 'pre-locale-token'`);
    const bound = [{ column_name: 'session_id' }, { column_name: 'session_started_at' }];
    expect(await sessionColumns()).toEqual(bound);
    expect(await sessionIndex()).toHaveLength(1);
    await ds.query(`UPDATE device_tokens SET session_id = gen_random_uuid(), session_started_at = now() WHERE token = 'pre-locale-token'`);
    await ds.undoLastMigration(); // device token sessions
    expect(await sessionColumns()).toEqual([]);
    expect(await sessionIndex()).toEqual([]);
    expect(await phone()).toMatchObject([{ user_id: id, locale: 'en' }]);
    await ds.runMigrations();
    expect(await sessionColumns()).toEqual(bound);
    expect(await sessionIndex()).toHaveLength(1);
    expect(await phone()).toMatchObject([{ user_id: id, session_id: null, session_started_at: null }]);
  } finally {
    await ds.destroy();
  }
  // Builds and drops the whole schema (PostGIS included) several times, and every migration adds work: 2–5 s under
  // full-suite load had reached Jest's 5 s default (user's call, 2026-11-18)
}, 30_000);
