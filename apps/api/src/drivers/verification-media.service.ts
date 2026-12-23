import { VERIFICATION_MEDIA_RULES, type VerificationMediaSlot } from '@lern/contracts';
import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { DataSource, type EntityManager } from 'typeorm';
import { bindIdempotentBody, peekIdempotentReplay, runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { sniffMedia } from './domain/sniff-media';
import { DriversRepository } from './drivers.repository';
import { type ClaimedMedia, VerificationMediaRepository, type ViewableAttempt } from './verification-media.repository';
import { VerificationMediaStore } from './verification-media.store';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Far inside the 15-minute staging grace, so a put can't land after the sweep purged its row
const PUT_TIMEOUT_MS = 60_000;
const DELETE_TIMEOUT_MS = 10_000;
const GET_TIMEOUT_MS = 30_000;
const UPLOADS_PER_DRIVER = 2;
const UPLOADS_PER_INSTANCE = 10;
const PURGE_BATCH = 100;

const refuse = (status: HttpStatus, code: string, message: string) => new HttpException({ statusCode: status, code, message }, status);
const tooLarge = () => refuse(HttpStatus.PAYLOAD_TOO_LARGE, 'MEDIA_TOO_LARGE', 'Capture is larger than this slot allows');
const unsupported = () => refuse(HttpStatus.UNSUPPORTED_MEDIA_TYPE, 'MEDIA_TYPE_UNSUPPORTED', 'Capture type is not accepted for this slot');
const notOpen = () => refuse(HttpStatus.CONFLICT, 'VERIFICATION_NOT_OPEN', 'Verification attempt is not open for captures');
const unavailable = (verb = 'stored') => refuse(HttpStatus.SERVICE_UNAVAILABLE, 'MEDIA_STORE_UNAVAILABLE', `Capture could not be ${verb}; try again`);
// Logs name a row and a slot, never bytes, keys or signed headers: fs errors carry the path, so only their code
const reason = (err: unknown) => {
  const { code } = err as NodeJS.ErrnoException;
  return typeof code === 'string' ? code : (err as Error).message;
};

// Reads the body up to `max` bytes, counting what arrives rather than what Content-Length claims. destroyOnReturn false:
// leaving early must not destroy the socket, or the client never gets its 413.
async function readCapped(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > max) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof HttpException || req.complete) throw err;
  }
  // A client that went away is no server error: nobody reads this answer
  if (!req.complete) throw new BadRequestException('Upload was interrupted');
  return Buffer.concat(chunks, size);
}

// Driver verification captures (M7.D1 A2/A3). Bytes go to the store outside any transaction, between a committed staging
// row and its promotion under the drivers row lock; every row that still has an object carries purge_after for the sweep,
// except a submitted attempt's captures, which are held until the decision.
@Injectable()
export class VerificationMediaService {
  private readonly logger = new Logger(VerificationMediaService.name);
  private inFlight = 0;
  private readonly perDriver = new Map<string, number>();

  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversRepository,
    private readonly media: VerificationMediaRepository,
    private readonly store: VerificationMediaStore,
  ) {}

  async upload(driverId: string, attemptId: string, slot: VerificationMediaSlot, req: IncomingMessage): Promise<void> {
    if (!UUID.test(attemptId) || !(await this.media.ownsAttempt(attemptId, driverId))) throw new NotFoundException('Verification attempt not found');
    const rules = VERIFICATION_MEDIA_RULES[slot];
    const declared = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (!declared || !rules.types.includes(declared)) throw unsupported();
    if (Number(req.headers['content-length']) > rules.maxBytes) throw tooLarge();
    const release = this.take(driverId);
    try {
      const bytes = await readCapped(req, rules.maxBytes);
      if (!bytes.length) throw new BadRequestException('Capture is empty');
      if (sniffMedia(bytes) !== declared) throw unsupported();
      bindIdempotentBody(createHash('sha256').update(bytes).digest('hex'));
      // Before the open check: a retry after the attempt closed still gets its original answer
      if ((await peekIdempotentReplay(this.db)).hit) return;
      await this.keep(driverId, attemptId, slot, declared, bytes);
    } finally {
      release();
    }
  }

  // Staff review (the admin module checks who may): in the caller's transaction, or on its plain manager
  view(m: EntityManager, attemptId: string, slot: VerificationMediaSlot): Promise<ViewableAttempt | undefined> {
    return this.media.view(m, attemptId, slot);
  }

  // undefined = the object is gone (swept since the check, or past the bucket's own lifecycle)
  read(id: string, slot: VerificationMediaSlot, objectKey: string): Promise<Buffer | undefined> {
    return this.store.get(objectKey, AbortSignal.timeout(GET_TIMEOUT_MS)).catch((err: unknown) => {
      this.logger.warn(`media ${id} (${slot}) not read: ${reason(err)}`);
      throw unavailable('read');
    });
  }

  // Taken before the first body byte, released when the request ends however it ends.
  // shortcut: counted per instance in memory (at most 10 × 15 MiB buffered); stream to the store when load needs it.
  private take(driverId: string): () => void {
    if (this.inFlight >= UPLOADS_PER_INSTANCE) throw refuse(HttpStatus.SERVICE_UNAVAILABLE, 'MEDIA_UPLOADS_BUSY', 'Too many uploads in progress; try again');
    const mine = this.perDriver.get(driverId) ?? 0;
    if (mine >= UPLOADS_PER_DRIVER) throw refuse(HttpStatus.TOO_MANY_REQUESTS, 'MEDIA_UPLOADS_IN_PROGRESS', 'Finish the uploads in progress first');
    this.inFlight++;
    this.perDriver.set(driverId, mine + 1);
    return () => {
      this.inFlight--;
      const left = this.perDriver.get(driverId)! - 1;
      if (left) this.perDriver.set(driverId, left);
      else this.perDriver.delete(driverId);
    };
  }

  private async keep(driverId: string, attemptId: string, slot: VerificationMediaSlot, contentType: string, bytes: Buffer): Promise<void> {
    const objectKey = `verification/${attemptId}/${slot}/${randomUUID()}`;
    const staged = await this.media.stage(attemptId, driverId, slot, objectKey, contentType);
    if (!staged?.open) throw notOpen();
    if (!staged.id) throw refuse(HttpStatus.TOO_MANY_REQUESTS, 'MEDIA_UPLOAD_LIMIT', 'Too many uploads for this attempt');
    const id = staged.id;
    let stored = false;
    let promoted = false;
    let replaced: string[] = [];
    try {
      await this.store.put(objectKey, bytes, contentType, AbortSignal.timeout(PUT_TIMEOUT_MS)).catch((err: unknown) => {
        this.logger.warn(`media ${id} (${slot}) not stored: ${reason(err)}`);
        throw unavailable();
      });
      stored = true;
      // Lock order: drivers row, then attempts, then media
      await runIdempotentTx(
        this.db,
        async (tx) => {
          if ((await this.drivers.lockVerification(tx, driverId)) !== 'pending' || !(await this.media.attemptOpen(tx, attemptId, driverId))) throw notOpen();
          replaced = await this.media.retire(tx, attemptId, slot);
          // The upload waited past the staging grace and the sweep took its row: its object may be gone
          if (!(await this.media.activate(tx, id))) throw unavailable();
        },
        // Only for a fresh commit: a twin that replays the first one's receipt promoted nothing
        {
          afterCommit: () => {
            promoted = true;
          },
        },
      );
    } finally {
      // A committed upload stays a success: a failed delete is logged and left to the sweep. A failed put may still land
      // (S3 can commit an aborted PUT), so its row stays staging and the sweep deletes it after the grace.
      if (promoted) for (const old of replaced) await this.purge(old, 'purge_pending');
      else if (stored) await this.purge(id, 'staging');
    }
  }

  private async purge(id: string, from: 'staging' | 'purge_pending'): Promise<void> {
    const row = await this.media.claim(id, from).catch((err: unknown) => void this.logger.warn(`media ${id} not claimed for purge: ${reason(err)}`));
    if (row) await this.delete(row);
  }

  // The sweep: due orphans, retakes and expired captures, a bounded batch at a time, until none that were due when it
  // started is left. A failed delete never stops the others; its lease keeps it for a later run. A batch where every
  // delete failed means the store is down: the run stops, and the leases bring those rows back.
  // shortcut: runs on the shared matching worker (one job at a time). A store that is down holds it for one batch's
  // delete timeout (10 s); a slow store that still deletes holds it for (due batches × up to 10 s). Give the sweep its
  // own worker when volume or store latency grows.
  async purgeDue(): Promise<void> {
    const cutoff = await this.media.clock();
    for (let batch = await this.media.claimDue(cutoff, PURGE_BATCH); batch.length; batch = await this.media.claimDue(cutoff, PURGE_BATCH)) {
      if (!(await Promise.all(batch.map((row) => this.delete(row)))).some(Boolean)) return;
    }
  }

  // The claim committed first, so no live row points at the object while it goes. false = not purged.
  private async delete(row: ClaimedMedia): Promise<boolean> {
    try {
      await this.store.delete(row.objectKey, AbortSignal.timeout(DELETE_TIMEOUT_MS));
      await this.media.markPurged(row.id);
      return true;
    } catch (err) {
      this.logger.warn(`media ${row.id} (${row.slot}) not purged: ${reason(err)}`);
      return false;
    }
  }
}
