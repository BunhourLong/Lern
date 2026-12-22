import { IDEMPOTENCY_KEY_HEADER, idempotencyKeySchema } from '@lern/contracts';
import {
  BadRequestException,
  type CallHandler,
  ConflictException,
  type ExecutionContext,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  type NestInterceptor,
  UnprocessableEntityException,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { map, Observable } from 'rxjs';
import type { DataSource, EntityManager } from 'typeorm';

type Req = {
  method: string;
  originalUrl: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  user?: { id: string };
  staff?: { staffUserId: string };
};
type Id = [scope: string, key: string];
type Row = { request_hash: Buffer; response: Buffer | null };
type Schema = { parse(value: unknown): unknown };
type Ctx = { id: Id; material: string; requestHash: Buffer; responseKey: Buffer; validate?: (value: unknown) => unknown; handled: boolean };

// nestjs-zod 5 keeps @ZodSerializerDto under this key without exporting it
const SERIALIZER_DTO = 'ZOD_SERIALIZER_DTO_OPTIONS';
const storage = new AsyncLocalStorage<Ctx>();

const derive = (purpose: string, material: string) => createHash('sha256').update(`${purpose}\0${material}`).digest();

// Responses are encrypted with a key derived from the request, which the table never stores. Where the
// request carries a strong secret (a 256-bit refresh token), a database reader can't recover the tokens
// issued for it. Don't put this on a route whose secret is guessable (an OTP code): it can be brute-forced.
function seal(body: unknown, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(body ?? null)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function open(sealed: Buffer, key: Buffer): unknown {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString());
}

async function select(m: DataSource | EntityManager, id: Id): Promise<Row | undefined> {
  const [row] = await m.query<Row[]>('SELECT request_hash, response FROM idempotency_keys WHERE scope = $1 AND key = $2', id);
  return row;
}

function replay(row: Row | undefined, requestHash: Buffer, responseKey: Buffer): unknown {
  if (row && (row.request_hash.length !== requestHash.length || !timingSafeEqual(row.request_hash, requestHash))) {
    throw new UnprocessableEntityException('Idempotency-Key was already used for a different request');
  }
  // Every claim now commits together with its response, so a stored NULL predates M7.S3 and its outcome is unknown.
  // Age proves nothing: never clear it to let a retry run again.
  if (!row?.response) {
    throw new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      code: 'IDEMPOTENCY_OUTCOME_UNRESOLVED',
      message: 'Previous attempt with this Idempotency-Key did not record its response; reconcile resource state before retrying with a new key',
    });
  }
  try {
    return open(row.response, responseKey);
  } catch {
    throw new InternalServerErrorException('Stored idempotency response could not be opened');
  }
}

// A 204 needs no handler result. Insert its sealed receipt in the action's transaction so a lost
// reply can never repeat a committed intervention. Concurrent duplicates wait for commit or rollback.
export async function claimStaffNoContent(tx: EntityManager, actorId: string, key: string, command: unknown[]): Promise<boolean> {
  const id: Id = [`staff:${actorId}`, key];
  const material = JSON.stringify([...id, ...command]);
  const requestHash = derive('request', material);
  const claimed = await tx.query<unknown[]>(
    `INSERT INTO idempotency_keys (scope, key, request_hash, response) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING RETURNING 1`,
    [...id, requestHash, seal(null, derive('response', material))],
  );
  if (claimed.length) return true;
  replay(await select(tx, id), requestHash, derive('response', material));
  return false;
}

// The business transaction of an @Idempotent() route: claims the key first (before any business lock, so distinct keys
// never contend and a duplicate waits here for the first one's commit or rollback), runs `work`, and stores the
// DTO-checked, sealed response in the same transaction. A failure anywhere rolls all of it back. `afterCommit` (outbox
// kick, redispatch) runs only for a fresh commit, never on a replay. `commitWithoutReceipt` commits the work but
// releases the key, for a refusal that must still commit (refresh-token reuse revokes the family, then answers 401).
export async function runIdempotentTx<T>(
  db: DataSource,
  work: (tx: EntityManager) => Promise<T>,
  opts: { afterCommit?: (value: T) => unknown; commitWithoutReceipt?: (value: T) => boolean } = {},
): Promise<T> {
  const ctx = storage.getStore();
  if (!ctx) {
    const value = await db.transaction(work);
    await opts.afterCommit?.(value);
    return value;
  }
  const { id, requestHash, responseKey } = ctx;
  const { value, fresh } = await db.transaction(async (tx) => {
    const claimed = await tx.query<unknown[]>(
      `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (scope, key) DO NOTHING RETURNING 1`,
      [...id, requestHash],
    );
    if (!claimed.length) return { value: replay(await select(tx, id), requestHash, responseKey) as T, fresh: false };
    const value = await work(tx);
    if (opts.commitWithoutReceipt?.(value)) {
      await tx.query('DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2', id);
      return { value, fresh: false };
    }
    const response = seal(ctx.validate ? ctx.validate(value) : value, responseKey);
    await tx.query('UPDATE idempotency_keys SET response = $3 WHERE scope = $1 AND key = $2', [...id, response]);
    return { value, fresh: true };
  });
  ctx.handled = true;
  // Outside the request's key, so a post-commit call never claims it again
  if (fresh) await storage.exit(() => opts.afterCommit?.(value));
  return value;
}

// A raw body (an upload) is not in req.body, so the material can't see it: the route binds its digest once it has read
// it, before peekIdempotentReplay or runIdempotentTx. Then the same key with other bytes is a 422, never a replay.
export function bindIdempotentBody(digest: string): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  const material = JSON.stringify([ctx.material, digest]);
  ctx.requestHash = derive('request', material);
  ctx.responseKey = derive('response', material);
}

// For a route with slow outside calls before its transaction (POST /quotes: OSRM, Redis): a stored response answers
// without them. A miss changes nothing; runIdempotentTx still decides.
export async function peekIdempotentReplay<T>(db: DataSource): Promise<{ hit: true; value: T } | { hit: false }> {
  const ctx = storage.getStore();
  if (!ctx) return { hit: false };
  const row = await select(db, ctx.id);
  if (!row) return { hit: false };
  const value = replay(row, ctx.requestHash, ctx.responseKey) as T;
  ctx.handled = true;
  return { hit: true, value };
}

// Runs after the guards (so req.user or req.staff is set) and before validation. It only parses the key; the route's
// service binds it to its own transaction with runIdempotentTx, and a keyed request answered without that fails closed.
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Req>();
    const header = req.headers[IDEMPOTENCY_KEY_HEADER.toLowerCase()];
    if (header === undefined) return next.handle();
    const parsed = idempotencyKeySchema.safeParse(header);
    if (!parsed.success) throw new BadRequestException('Idempotency-Key must be a UUID');

    // Staff ids get a prefix: staff and app users are different tables, and their keys must never meet
    const id: Id = [req.staff ? `staff:${req.staff.staffUserId}` : (req.user?.id ?? 'public'), parsed.data.toLowerCase()];
    const material = JSON.stringify([req.method, req.originalUrl, ...id, req.body ?? null]);
    const dto = this.reflector.get<Schema | { schema: Schema } | undefined>(SERIALIZER_DTO, context.getHandler());
    const schema = dto && ('schema' in dto ? dto.schema : dto);
    const ctx: Ctx = {
      id,
      material,
      requestHash: derive('request', material),
      responseKey: derive('response', material),
      // The stored response is what the serializer would send: unknown fields stripped, a bad shape refused before commit
      validate: schema && ((value) => schema.parse(value)),
      handled: false,
    };
    // Nest subscribes lazily, so the store is entered at subscription, around the handler's whole async run
    return new Observable((subscriber) =>
      storage.run(ctx, () =>
        next
          .handle()
          .pipe(
            map((body: unknown) => {
              if (!ctx.handled) throw new InternalServerErrorException('Idempotent route completed without binding receipt to a transaction');
              return body;
            }),
          )
          .subscribe(subscriber),
      ),
    );
  }
}

// For mutating routes: a retry with the same Idempotency-Key gets the original response instead of a second effect
export const Idempotent = () => UseInterceptors(IdempotencyInterceptor);
