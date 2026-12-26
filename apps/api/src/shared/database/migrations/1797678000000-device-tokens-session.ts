import type { MigrationInterface, QueryRunner } from 'typeorm';

// The sign-in that registered a phone (M9.21): the refresh family and when it began. NULL on rows from before.
export class DeviceTokensSession1797678000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE device_tokens ADD COLUMN session_id uuid, ADD COLUMN session_started_at timestamptz');
    await q.query('CREATE INDEX device_tokens_session_idx ON device_tokens (session_id)');
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX device_tokens_session_idx');
    await q.query('ALTER TABLE device_tokens DROP COLUMN session_id, DROP COLUMN session_started_at');
  }
}
