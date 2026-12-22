import type { MigrationInterface, QueryRunner } from 'typeorm';

// One row per stored capture, kept after its object is deleted as the record of the deletion (M7.D1 A3). Every row that
// still has an object carries purge_after, so one sweep predicate covers orphans, retakes and expired attempts. The FK is
// NO ACTION, not CASCADE: deleting an attempt must never erase the only record of an object key.
export class CreateVerificationMedia1797159600000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE verification_media (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        attempt_id uuid NOT NULL REFERENCES driver_verifications (id),
        slot text NOT NULL CHECK (slot IN ('national_id', 'driving_licence', 'selfie_video')),
        object_key text NOT NULL UNIQUE,
        content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime')),
        state text NOT NULL CHECK (state IN ('staging', 'active', 'purge_pending', 'purged')),
        purge_after timestamptz,
        purge_reason text CHECK (purge_reason IN ('orphan', 'replaced', 'expired')),
        purge_attempts integer NOT NULL DEFAULT 0,
        purged_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT verification_media_purged_at CHECK ((state = 'purged') = (purged_at IS NOT NULL))
      )`);
    await q.query(`CREATE UNIQUE INDEX verification_media_one_active_idx ON verification_media (attempt_id, slot) WHERE state = 'active'`);
    await q.query('CREATE INDEX verification_media_attempt_idx ON verification_media (attempt_id)');
    await q.query(`CREATE INDEX verification_media_purge_due_idx ON verification_media (purge_after) WHERE state <> 'purged'`);
  }

  async down(q: QueryRunner): Promise<void> {
    // Dropping the table would forget objects that still exist in the store
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM verification_media WHERE state <> 'purged') THEN
          RAISE EXCEPTION 'verification_media has unpurged captures: purge them before rolling back';
        END IF;
      END $$`);
    await q.query('DROP TABLE verification_media');
  }
}
