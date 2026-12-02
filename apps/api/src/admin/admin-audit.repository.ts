import { adminPermissionSchema, adminReasonSchema } from '@lern/contracts';
import { BadRequestException, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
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
// change commit or roll back together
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
}
