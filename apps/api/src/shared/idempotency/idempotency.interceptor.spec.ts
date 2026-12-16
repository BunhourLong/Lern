import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ZodSerializerDto } from 'nestjs-zod';
import { defer, lastValueFrom } from 'rxjs';
import type { DataSource } from 'typeorm';
import { z } from 'zod';
import { IdempotencyInterceptor, runIdempotentTx } from './idempotency.interceptor';

// The interceptor and the transaction binding against a scripted DataSource. What Postgres does with the statements
// (locks, rollback, commit) is covered by test/idempotency-atomic.int-spec.ts.
type Query = { sql: string; params: unknown[] };
type Stored = { request_hash: Buffer; response: Buffer | null };

function fakeDb(stored?: Stored) {
  const queries: Query[] = [];
  const query = (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.startsWith('INSERT')) return Promise.resolve(stored ? [] : [1]);
    if (sql.startsWith('SELECT')) return Promise.resolve(stored ? [stored] : []);
    return Promise.resolve([]);
  };
  const db = { transaction: (work: (tx: unknown) => Promise<unknown>) => work({ query }), query } as unknown as DataSource;
  return { db, queries };
}

const Dto = z.object({ id: z.string() });
class Handlers {
  @ZodSerializerDto(Dto)
  withDto(this: void) {}
}

function call(handler: () => Promise<unknown>, key = '3f1c9a5e-0b7d-4c2e-9f6a-1d2b3c4d5e6f') {
  const req = { method: 'PATCH', originalUrl: '/x', headers: { 'idempotency-key': key }, body: { a: 1 }, user: { id: 'u1' } };
  const context = {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => Handlers.prototype.withDto,
  } as unknown as ExecutionContext;
  const next: CallHandler = { handle: () => defer(handler) };
  return lastValueFrom(new IdempotencyInterceptor(new Reflector()).intercept(context, next));
}

const claimOf = (queries: Query[]) => queries.find((q) => q.sql.startsWith('INSERT'))!.params;
const receiptOf = (queries: Query[]) => queries.find((q) => q.sql.startsWith('UPDATE'))?.params[2] as Buffer | undefined;

it('fails closed when a keyed route answers without binding its receipt to a transaction', async () => {
  await expect(call(() => Promise.resolve({ id: 'r1' }))).rejects.toMatchObject({ status: 500 });
});

it('stores the response as the serializer sends it: unknown fields stripped before the receipt is sealed', async () => {
  const first = fakeDb();
  await expect(call(() => runIdempotentTx(first.db, () => Promise.resolve({ id: 'r1', secret: 'x' })))).resolves.toEqual({ id: 'r1', secret: 'x' });
  const [, , requestHash] = claimOf(first.queries) as [string, string, Buffer];
  const retry = fakeDb({ request_hash: requestHash, response: receiptOf(first.queries)! });
  await expect(call(() => runIdempotentTx(retry.db, () => Promise.reject(new Error('work ran on a replay'))))).resolves.toEqual({ id: 'r1' });
});

it('refuses a response that breaks the route DTO before writing the receipt', async () => {
  const { db, queries } = fakeDb();
  await expect(call(() => runIdempotentTx(db, () => Promise.resolve({ id: 7 })))).rejects.toBeInstanceOf(z.ZodError);
  expect(receiptOf(queries)).toBeUndefined();
});

it('claims the same key and request hash whatever the UUID case', async () => {
  const lower = fakeDb();
  const upper = fakeDb();
  await call(() => runIdempotentTx(lower.db, () => Promise.resolve({ id: 'r1' })), '3f1c9a5e-0b7d-4c2e-9f6a-1d2b3c4d5e6f');
  await call(() => runIdempotentTx(upper.db, () => Promise.resolve({ id: 'r1' })), '3F1C9A5E-0B7D-4C2E-9F6A-1D2B3C4D5E6F');
  expect(claimOf(upper.queries)).toEqual(claimOf(lower.queries));
  expect(claimOf(lower.queries)[1]).toBe('3f1c9a5e-0b7d-4c2e-9f6a-1d2b3c4d5e6f');
});

it('answers 422, not a RangeError, for a stored request hash of another length', async () => {
  const first = fakeDb();
  await call(() => runIdempotentTx(first.db, () => Promise.resolve({ id: 'r1' })));
  const [, , requestHash] = claimOf(first.queries) as [string, string, Buffer];
  const truncated = fakeDb({ request_hash: requestHash.subarray(0, 16), response: receiptOf(first.queries)! });
  await expect(call(() => runIdempotentTx(truncated.db, () => Promise.resolve({ id: 'r2' })))).rejects.toMatchObject({ status: 422 });
});

it('answers 500 for a receipt it cannot open and leaves the row for reconciliation', async () => {
  const first = fakeDb();
  await call(() => runIdempotentTx(first.db, () => Promise.resolve({ id: 'r1' })));
  const [, , requestHash] = claimOf(first.queries) as [string, string, Buffer];
  const corrupt = fakeDb({ request_hash: requestHash, response: Buffer.alloc(40, 7) });
  await expect(call(() => runIdempotentTx(corrupt.db, () => Promise.resolve({ id: 'r2' })))).rejects.toMatchObject({ status: 500 });
  expect(corrupt.queries.map((q) => q.sql.split(' ')[0])).toEqual(['INSERT', 'SELECT']);
});
