import type { MigrationInterface, QueryRunner } from 'typeorm';

const check = (reasons: string) => `
  ALTER TABLE verification_media
    DROP CONSTRAINT verification_media_purge_reason_check,
    ADD CONSTRAINT verification_media_purge_reason_check CHECK (purge_reason IN (${reasons}))`;

// The staff decision schedules a capture's deletion (M7.D1 A3), and the row records which decision it was
export class MediaPurgeReasons1797246000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(check(`'orphan', 'replaced', 'expired', 'approved', 'rejected'`));
  }

  async down(q: QueryRunner): Promise<void> {
    // The row is the record of why an object was deleted: never rewrite it to fit the older CHECK
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM verification_media WHERE purge_reason IN ('approved', 'rejected')) THEN
          RAISE EXCEPTION 'verification_media has captures with reason approved or rejected: cannot roll back';
        END IF;
      END $$`);
    await q.query(check(`'orphan', 'replaced', 'expired'`));
  }
}
