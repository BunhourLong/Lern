import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { createSuperAdmin } from '../../src/admin/create-super-admin';
import { hashSessionToken } from '../../src/admin/staff-auth.service';

export type Staff = { id: string; cookie: string; csrf: string; sessionId: string };
export type Method = 'post' | 'put' | 'patch' | 'delete';

// Staff actors for admin suites. `app` is read lazily: suites boot it in beforeAll.
export function staffHelpers(app: () => INestApplication<App>) {
  const sql = <T = unknown>(query: string, params: unknown[] = []) => app().get(DataSource).query<T>(query, params);

  const send = (s: Staff, method: Method, path: string, body?: object, key?: string) => {
    const req = request(app().getHttpServer())[method](path).set('cookie', s.cookie).set('x-csrf-token', s.csrf);
    if (key) void req.set('idempotency-key', key);
    return body === undefined ? req : req.send(body);
  };

  // A live session straight in the table: no login round trip, so a suite never touches the login rate limits
  async function sessionFor(staffUserId: string, extra = '', sessionId?: string): Promise<Staff> {
    const raw = randomBytes(32).toString('base64url');
    const csrf = randomBytes(32).toString('base64url');
    const [{ id }] = await sql<{ id: string }[]>(
      `INSERT INTO staff_sessions (id, staff_user_id, token_hash, csrf_token, expires_at, created_ip, user_agent)
       VALUES (coalesce($4::uuid, gen_random_uuid()), $1, $2, $3, now() + interval '8 hours', '203.0.113.7', 'probe') RETURNING id`,
      [staffUserId, hashSessionToken(raw), csrf, sessionId ?? null],
    );
    if (extra) await sql(`UPDATE staff_sessions SET ${extra} WHERE id = $1`, [id]);
    return { id: staffUserId, cookie: `lern_staff=${raw}`, csrf, sessionId: id };
  }

  async function superAdmin(): Promise<Staff> {
    const { id } = await createSuperAdmin(app().get(DataSource), {
      email: `sa-${randomUUID()}@lern.example`,
      displayName: 'SA',
      password: 'correct horse battery',
    });
    return sessionFor(id);
  }

  async function staffWith(roleIds: string[], displayName = 'Staff', email = `staff-${randomUUID()}@lern.example`): Promise<Staff> {
    const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_users (email, display_name) VALUES ($1, $2) RETURNING id`, [email, displayName]);
    for (const roleId of roleIds) await sql('INSERT INTO staff_role_assignments (staff_user_id, role_id) VALUES ($1, $2)', [id, roleId]);
    return sessionFor(id);
  }

  async function customRole(permissions: string[], assignableBy: string[] = []): Promise<string> {
    const slug = `r_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const [{ id }] = await sql<{ id: string }[]>(`INSERT INTO staff_roles (slug, name) VALUES ($1, 'Probe') RETURNING id`, [slug]);
    await sql('INSERT INTO staff_role_permissions (role_id, permission) SELECT $1, unnest($2::text[])', [id, permissions]);
    await sql('INSERT INTO staff_role_assignable_by (role_id, assigner_role_id) SELECT $1, unnest($2::uuid[])', [id, assignableBy]);
    return id;
  }

  const staffWithPerms = async (...permissions: string[]) => staffWith([await customRole(permissions)]);

  return { send, sessionFor, superAdmin, staffWith, customRole, staffWithPerms };
}
