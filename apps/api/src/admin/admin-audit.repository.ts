import { type AdminAuditLogItem, type AdminAuditLogQuery, adminPermissionSchema, adminReasonSchema } from '@lern/contracts';
import { BadRequestException, Injectable } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { KeysetCursor } from '../shared/pagination/cursor';
import { z } from 'zod';
import { requiresWrittenReason } from './domain/attribute-rules';

const text = z.string().trim().min(1).max(200).refine((s) => !s.includes('\0'), 'Must not contain a NUL byte');
const entrySchema = z
  .object({
    staffUserId: z.uuid(),
    action: text,
    permission: adminPermissionSchema,
    targetType: text,
    targetId: text,
    reason: adminReasonSchema.nullish(),
    ip: text.nullish(),
    before: z.unknown().optional(),
    after: z.unknown().optional(),
  })
  .refine((e) => !requiresWrittenReason(e.permission) || e.reason, { message: 'This action needs a written reason', path: ['reason'] });

export type AdminAuditEntry = z.input<typeof entrySchema>;

// Never injected with a DataSource: the caller passes the transaction of the change it records, so the log line and the
// change commit or roll back together. search() reads only, on the DataSource its caller passes.
@Injectable()
export class AdminAuditRepository {
  async append(tx: EntityManager, entry: AdminAuditEntry): Promise<{ id: string }> {
    if (!tx.queryRunner?.isTransactionActive) throw new Error('AdminAuditRepository.append requires an active transaction');
    const parsed = entrySchema.safeParse(entry);
    if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
    const e = parsed.data;
    // node-pg sends a JS array as a Postgres array, which jsonb rejects: always send JSON text
    const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
    const [row] = await tx.query<{ id: string }[]>(
      `INSERT INTO admin_audit_log (staff_user_id, action, permission, target_type, target_id, reason, ip, before, after)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb) RETURNING id`,
      [e.staffUserId, e.action, e.permission, e.targetType, e.targetId, e.reason ?? null, e.ip ?? null, json(e.before), json(e.after)],
    );
    return row;
  }

  // Newest first. A filter left out ($n IS NULL) matches everything; Postgres plans each call with its values.
  // cursorAt keeps microseconds and (created_at, id) breaks ties, so rows sharing a created_at are never skipped or repeated.
  search(db: DataSource, q: AdminAuditLogQuery, after: KeysetCursor | null, limit: number): Promise<(AdminAuditLogItem & { cursorAt: string })[]> {
    return db.query(
      `SELECT a.id::text AS id, a.staff_user_id AS "staffUserId", u.email AS "staffEmail", u.display_name AS "staffDisplayName",
              a.action, a.permission, a.target_type AS "targetType", a.target_id AS "targetId", a.reason, a.ip, a.before, a.after,
              to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
              to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM admin_audit_log a JOIN staff_users u ON u.id = a.staff_user_id
       WHERE ($1::uuid IS NULL OR a.staff_user_id = $1)
         AND ($2::text IS NULL OR a.target_type = $2)
         AND ($3::text IS NULL OR a.target_id = $3)
         AND ($4::text IS NULL OR a.action = $4)
         AND ($5::text IS NULL OR a.permission = $5)
         AND ($6::timestamptz IS NULL OR a.created_at >= $6)
         AND ($7::timestamptz IS NULL OR a.created_at <= $7)
         AND ($8::timestamptz IS NULL OR (a.created_at, a.id) < ($8, $9::bigint))
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT $10`,
      [
        q.staffUserId ?? null,
        q.targetType ?? null,
        q.targetId ?? null,
        q.action ?? null,
        q.permission ?? null,
        q.from ?? null,
        q.to ?? null,
        after?.at ?? null,
        after?.id ?? null,
        limit,
      ],
    );
  }
}
