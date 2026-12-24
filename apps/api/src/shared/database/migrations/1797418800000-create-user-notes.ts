import type { MigrationInterface, QueryRunner } from 'typeorm';

// Staff notes about an app user (M7.A7a1). A note about an erased person goes with them; its author can't be deleted.
// Not blank as JS trim() sees it (as in the admin RBAC migration), so the CHECK agrees with the Zod schema
const NON_BLANK_RE = String.raw`[^\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`;

export class CreateUserNotes1797418800000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE user_notes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        staff_user_id uuid NOT NULL REFERENCES staff_users (id) ON DELETE RESTRICT,
        body text NOT NULL CHECK (body ~ '${NON_BLANK_RE}' AND char_length(body) <= 1000),
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query('CREATE INDEX user_notes_user_created_idx ON user_notes (user_id, created_at DESC, id DESC)');
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE user_notes');
  }
}
