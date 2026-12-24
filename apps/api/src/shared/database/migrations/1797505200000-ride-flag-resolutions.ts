import type { MigrationInterface, QueryRunner } from 'typeorm';

// Staff resolve ride flags (M7.A8a1): resolved_by is a staff account, not an app user, and the reason is kept on the
// flag. No mapping between the two kinds of id exists, so neither direction runs over a set resolved_by.
// Not blank as JS trim() sees it (as in the admin RBAC migration), so the CHECK agrees with the Zod schema
const NON_BLANK_RE = String.raw`[^\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`;

// Locked before the check, so no row can slip in between it and the foreign key change
async function refuseResolved(q: QueryRunner, message: string): Promise<void> {
  await q.query('LOCK TABLE ride_flags IN ACCESS EXCLUSIVE MODE');
  await q.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM ride_flags WHERE resolved_by IS NOT NULL) THEN
        RAISE EXCEPTION '${message}';
      END IF;
    END $$`);
}

export class RideFlagResolutions1797505200000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await refuseResolved(q, 'ride_flags has resolved_by values with no staff mapping: cannot migrate');
    await q.query(`
      ALTER TABLE ride_flags
        DROP CONSTRAINT ride_flags_resolved_by_fkey,
        ADD CONSTRAINT ride_flags_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES staff_users (id) ON DELETE RESTRICT,
        ADD COLUMN resolution_reason text,
        ADD CONSTRAINT ride_flags_resolution_complete CHECK (resolved_by IS NULL OR (
          resolved_at IS NOT NULL AND resolution_reason IS NOT NULL
          AND resolution_reason ~ '${NON_BLANK_RE}' AND char_length(resolution_reason) <= 1000))`);
    await q.query('CREATE INDEX ride_flags_ride_idx ON ride_flags (ride_id)');
    await q.query('CREATE INDEX ride_flags_created_idx ON ride_flags (created_at DESC, id DESC)');
  }

  async down(q: QueryRunner): Promise<void> {
    await refuseResolved(q, 'ride_flags has staff resolutions: cannot roll back');
    await q.query('DROP INDEX ride_flags_created_idx');
    await q.query('DROP INDEX ride_flags_ride_idx');
    await q.query(`
      ALTER TABLE ride_flags
        DROP CONSTRAINT ride_flags_resolution_complete,
        DROP COLUMN resolution_reason,
        DROP CONSTRAINT ride_flags_resolved_by_fkey,
        ADD CONSTRAINT ride_flags_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES users (id)`);
  }
}
