import type { MigrationInterface, QueryRunner } from 'typeorm';

// Disputes staff open about a ride and resolve once (M7.A8a2). Open = resolved_at is NULL; a ride may have several.
// Not blank as JS trim() sees it (as in the admin RBAC migration), so the CHECK agrees with the Zod schema
const NON_BLANK_RE = String.raw`[^\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`;

export class CreateRideDisputes1797591600000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE ride_disputes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id uuid NOT NULL REFERENCES rides (id),
        opened_by uuid NOT NULL REFERENCES staff_users (id) ON DELETE RESTRICT,
        description text NOT NULL CHECK (description ~ '${NON_BLANK_RE}' AND char_length(description) <= 1000),
        created_at timestamptz NOT NULL DEFAULT now(),
        resolved_at timestamptz,
        resolved_by uuid REFERENCES staff_users (id) ON DELETE RESTRICT,
        resolution_reason text,
        CONSTRAINT ride_disputes_resolution_complete CHECK (
          num_nulls(resolved_at, resolved_by, resolution_reason) IN (0, 3)
          AND (resolution_reason IS NULL OR (resolution_reason ~ '${NON_BLANK_RE}' AND char_length(resolution_reason) <= 1000)))
      )`);
    await q.query('CREATE INDEX ride_disputes_ride_idx ON ride_disputes (ride_id)');
    await q.query('CREATE INDEX ride_disputes_created_idx ON ride_disputes (created_at DESC, id DESC)');
  }

  // Never deletes a dispute. Locked before the check, so none can be opened between it and the drop.
  async down(q: QueryRunner): Promise<void> {
    await q.query('LOCK TABLE ride_disputes IN ACCESS EXCLUSIVE MODE');
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM ride_disputes) THEN
          RAISE EXCEPTION 'ride_disputes has rows: cannot roll back';
        END IF;
      END $$`);
    await q.query('DROP TABLE ride_disputes');
  }
}
