import { z } from 'zod';
import { adminPermissionSchema } from './admin-rbac.schema';

const nonBlankText = (max: number) =>
  z.string().trim().min(1).max(max).refine((s) => !s.includes('\0'), 'Must not contain a NUL byte');

// Postgres rejects year 0, zones beyond +-15:59 and very long fractions (a 500), and rounds past microseconds (which
// would move an inclusive bound); everything else it stores is a fine bound
const boundedDatetimeSchema = z.iso.datetime({ offset: true }).refine((v) => {
  const zone = /([+-])(\d{2}):(\d{2})$/.exec(v);
  const offsetMin = zone ? Number(zone[2]) * 60 + Number(zone[3]) : 0;
  const frac = /\.(\d+)/.exec(v)?.[1];
  return !v.startsWith('0000') && offsetMin <= 15 * 60 + 59 && (!frac || frac.length <= 6);
}, 'Time out of range');

// Compares two of the times above as instants to the digit: Date.parse stops at milliseconds, Postgres keeps microseconds
function compareInstants(a: string, b: string): number {
  const whole = (v: string) => Date.parse(v.replace(/\.\d+/, ''));
  if (whole(a) !== whole(b)) return whole(a) - whole(b);
  const [fa, fb] = [a, b].map((v) => /\.(\d+)/.exec(v)?.[1] ?? '');
  const n = Math.max(fa.length, fb.length);
  const [pa, pb] = [fa.padEnd(n, '0'), fb.padEnd(n, '0')];
  return pa === pb ? 0 : pa < pb ? -1 : 1;
}

// GET /admin/audit-logs: newest first. from and to are inclusive; cursor is an opaque token the server made.
export const adminAuditLogQuerySchema = z
  .object({
    staffUserId: z.uuid().optional(),
    targetType: nonBlankText(200).optional(),
    targetId: nonBlankText(200).optional(),
    action: nonBlankText(200).optional(),
    permission: adminPermissionSchema.optional(),
    from: boundedDatetimeSchema.optional(),
    to: boundedDatetimeSchema.optional(),
    // base64url only: Buffer.from(…, 'base64url') skips other characters, so a mangled token would still decode
    cursor: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  // As instants: with offsets, text order is not time order
  .refine((q) => q.from === undefined || q.to === undefined || compareInstants(q.from, q.to) <= 0, {
    message: 'from must not be after to',
    path: ['from'],
  });
export type AdminAuditLogQuery = z.infer<typeof adminAuditLogQuerySchema>;

// id is the log's bigint identity, as text; createdAt is ISO-8601 UTC in ms
export const adminAuditLogItemSchema = z.object({
  id: z.string(),
  staffUserId: z.uuid(),
  staffEmail: z.string(),
  staffDisplayName: z.string(),
  action: z.string(),
  permission: adminPermissionSchema,
  targetType: z.string(),
  targetId: z.string(),
  reason: z.string().nullable(),
  ip: z.string().nullable(),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  createdAt: z.iso.datetime(),
});
export type AdminAuditLogItem = z.infer<typeof adminAuditLogItemSchema>;

export const adminAuditLogPageSchema = z.object({
  items: z.array(adminAuditLogItemSchema),
  nextCursor: z.string().nullable(),
});
export type AdminAuditLogPage = z.infer<typeof adminAuditLogPageSchema>;
