import type { MigrationInterface, QueryRunner } from 'typeorm';

const participantReasons = "'changed_mind', 'waited_too_long', 'driver_not_moving', 'rider_unreachable', 'vehicle_problem', 'other'";

export class StaffRideEvents1797073200000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE ride_events
        DROP CONSTRAINT ride_events_actor_check,
        DROP CONSTRAINT ride_events_check,
        ADD COLUMN staff_actor_id uuid REFERENCES staff_users (id),
        ADD CONSTRAINT ride_events_attribution CHECK (
          (actor IN ('rider', 'driver') AND actor_id IS NOT NULL AND staff_actor_id IS NULL) OR
          (actor = 'system' AND actor_id IS NULL AND staff_actor_id IS NULL) OR
          (actor = 'admin' AND status = 'cancelled' AND actor_id IS NULL AND staff_actor_id IS NOT NULL)
        )`);
    await q.query(`
      ALTER TABLE rides DROP CONSTRAINT rides_cancel_reason_check,
        ADD CONSTRAINT rides_cancel_reason_check CHECK (cancel_reason IN (${participantReasons}, 'driver_restricted'))`);
  }

  async down(q: QueryRunner): Promise<void> {
    // Validate legacy checks before dropping attribution. A database with interventions must roll forward.
    await q.query(`
      ALTER TABLE ride_events
        ADD CONSTRAINT ride_events_actor_check CHECK (actor IN ('rider', 'driver', 'system')),
        ADD CONSTRAINT ride_events_check CHECK ((actor = 'system') = (actor_id IS NULL))`);
    await q.query(`
      ALTER TABLE rides DROP CONSTRAINT rides_cancel_reason_check,
        ADD CONSTRAINT rides_cancel_reason_check CHECK (cancel_reason IN (${participantReasons}))`);
    await q.query('ALTER TABLE ride_events DROP CONSTRAINT ride_events_attribution, DROP COLUMN staff_actor_id');
  }
}
