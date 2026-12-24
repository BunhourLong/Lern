import type { MigrationInterface, QueryRunner } from 'typeorm';

// The reason a refused driver reads, apart from the staff note in decision_reason. Additive: rows refused before stay
// null and read as `other`, and the previous API build keeps working.
export class VerificationRefusalReason1797332400000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE driver_verifications
        ADD COLUMN refusal_reason text,
        ADD CONSTRAINT driver_verifications_refusal_reason_check CHECK (refusal_reason IN (
          'national_id_unclear', 'driving_licence_unclear', 'document_expired', 'document_not_accepted',
          'selfie_unclear', 'selfie_prompt_missed', 'other')),
        ADD CONSTRAINT driver_verifications_refusal_reason_rejected CHECK (refusal_reason IS NULL OR status = 'rejected')`);
  }

  async down(q: QueryRunner): Promise<void> {
    // What the driver was told is part of the decision record: never drop it
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM driver_verifications WHERE refusal_reason IS NOT NULL) THEN
          RAISE EXCEPTION 'driver_verifications has refusal reasons: cannot roll back';
        END IF;
      END $$`);
    await q.query(`
      ALTER TABLE driver_verifications
        DROP CONSTRAINT driver_verifications_refusal_reason_rejected,
        DROP COLUMN refusal_reason`);
  }
}
