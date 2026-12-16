import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { bigintCursorIdSchema, decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from './cursor';

const at = '2030-01-02T03:04:05.123456Z';
const token = (c: unknown) => Buffer.from(JSON.stringify(c)).toString('base64url');
const refused = (t: string, schema: z.ZodType<string> = bigintCursorIdSchema) => expect(() => decodeKeysetCursor(t, schema)).toThrow(BadRequestException);

it('round-trips a uuid or a bigint id with a microsecond time', () => {
  const id = randomUUID();
  expect(decodeKeysetCursor(encodeKeysetCursor({ at, id }), uuidCursorIdSchema)).toEqual({ at, id });
  expect(decodeKeysetCursor(encodeKeysetCursor({ at, id: '9223372036854775807' }), bigintCursorIdSchema)).toEqual({ at, id: '9223372036854775807' });
});

it('refuses malformed tokens', () => {
  for (const t of ['', 'not-a-cursor', '%%%', Buffer.from('{bad json').toString('base64url'), token(null), token({ at })]) refused(t);
  refused(token({ at, id: '1' }), uuidCursorIdSchema);
  refused(token({ at, id: randomUUID() }));
});

it('refuses times Postgres cannot store or that lose precision', () => {
  refused(token({ at: '0000-01-01T00:00:00.000000Z', id: '1' }));
  refused(token({ at: '2030-01-02T03:04:05.123Z', id: '1' }));
  refused(token({ at: '2030-02-30T00:00:00.000000Z', id: '1' }));
});

it('refuses bigint ids outside 1..int8 max', () => {
  for (const id of ['0', '-1', '01', '1.5', '9223372036854775808', '99999999999999999999', 1]) refused(token({ at, id }));
});
