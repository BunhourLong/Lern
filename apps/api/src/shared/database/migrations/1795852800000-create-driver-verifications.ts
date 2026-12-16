import type { MigrationInterface, QueryRunner } from 'typeorm';

// Driver identity checks (M7.1): one row per attempt, so the history of retries stays. The partial unique index allows
// one open attempt per driver, decided by the database however many requests race. Status and provider lists are
// frozen here (not imported from contracts): this migration must keep meaning what it meant when it ran.
export class CreateDriverVerifications1795852800000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE driver_verifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id uuid NOT NULL REFERENCES drivers (user_id) ON DELETE CASCADE,
        provider text NOT NULL CHECK (provider IN ('manual', 'dev', 'didit')),
        provider_session_id text UNIQUE,
        status text NOT NULL CHECK (status IN ('pending_capture', 'submitted', 'approved', 'rejected', 'expired')),
        liveness_prompt jsonb,
        licence_qr_text text,
        decision_reason text,
        decision_summary jsonb,
        decided_by uuid REFERENCES staff_users (id),
        decided_at timestamptz,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT driver_verifications_manual_prompt CHECK (provider <> 'manual' OR liveness_prompt IS NOT NULL),
        CONSTRAINT driver_verifications_decided_at CHECK ((status IN ('approved', 'rejected')) = (decided_at IS NOT NULL))
      )`);
    await q.query(
      `CREATE UNIQUE INDEX driver_verifications_one_open_idx ON driver_verifications (driver_id)
       WHERE status IN ('pending_capture', 'submitted')`,
    );
    // The driver's latest attempt, and the attempts in the last 24 h
    await q.query('CREATE INDEX driver_verifications_driver_created_idx ON driver_verifications (driver_id, created_at DESC)');
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX driver_verifications_driver_created_idx');
    await q.query('DROP INDEX driver_verifications_one_open_idx');
    await q.query('DROP TABLE driver_verifications');
  }
}
