import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

// Keyset pagination tokens: at is the last row's created_at to the microsecond (a Date would keep ms only, and skip
// or repeat rows), id breaks ties. zod already rejects impossible days; Postgres has no year 0, so that one is refused
// here (a 500 otherwise).
const atSchema = z.iso.datetime({ precision: 6 }).refine((at) => !at.startsWith('0000'), 'cursor time out of range');

export const uuidCursorIdSchema = z.uuid();
// A Postgres bigint identity: positive and within int8, or the ::bigint cast fails with a 500 (22003). One check: zod
// runs a refine even after a failed regex, and BigInt() throws on non-digits.
export const bigintCursorIdSchema = z
  .string()
  .refine((id) => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n, 'cursor id out of range');

export type KeysetCursor = { at: string; id: string };

export function decodeKeysetCursor(token: string, idSchema: z.ZodType<string>): KeysetCursor {
  let json: unknown = null;
  try {
    json = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    // not JSON: the schema refuses null below
  }
  const cursor = z.object({ at: atSchema, id: idSchema }).safeParse(json);
  if (!cursor.success) throw new BadRequestException('Invalid cursor');
  return cursor.data;
}

export const encodeKeysetCursor = (cursor: KeysetCursor): string => Buffer.from(JSON.stringify(cursor)).toString('base64url');
