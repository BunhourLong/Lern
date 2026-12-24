import type {
  AdminDriverBalance,
  AdminDriverDetail,
  AdminDriverState,
  AdminDriverVerificationDetail,
  AdminDriverVerificationHistoryPage,
  AdminDriverVerificationItem,
  ApplyDriver,
  Availability,
  DriverAvailabilityAction,
  DriverProfile,
  DriverVerification,
  DriverVerificationAttempt,
  Earnings,
  EarningsQuery,
  VerificationRefusalReason,
} from '@lern/contracts';
import { verificationMediaSlotSchema } from '@lern/contracts';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../shared/database/pg-error';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import type { KeysetCursor } from '../shared/pagination/cursor';
import { OutboxService } from '../outbox/outbox.service';
import { UsersService } from '../users/users.service';
import { driverGuidance } from './domain/driver-guidance';
import { DRIVERS_CONFIG, type DriversConfig } from './drivers.config';
import { DriversRepository } from './drivers.repository';
import { KycProvider } from './kyc.provider';
import { VerificationMediaRepository } from './verification-media.repository';
import { UUID } from './verification-media.service';

const ATTEMPTS_PER_DAY = 5;

// Same shape as the rides' INVALID_TRANSITION 409: clients branch on `code` and get the open attempt to resume
function inProgress(attempt: DriverVerificationAttempt): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: 'VERIFICATION_IN_PROGRESS',
    message: 'A verification attempt is already open',
    attempt,
  });
}

function notPending(verification: DriverVerification): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: 'VERIFICATION_NOT_OPEN',
    message: 'Driver is not waiting for verification',
    verification,
  });
}

@Injectable()
export class DriversService {
  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversRepository,
    private readonly media: VerificationMediaRepository,
    private readonly users: UsersService,
    private readonly kyc: KycProvider,
    private readonly outbox: OutboxService,
    @Inject(DRIVERS_CONFIG) private readonly config: DriversConfig,
  ) {}

  // Profile and role in one transaction: never a driver row without the role, or the reverse
  async apply(userId: string, input: ApplyDriver): Promise<DriverProfile> {
    return runIdempotentTx(this.db, async (tx) => {
      if (!(await this.drivers.insert(tx, userId, input))) throw new ConflictException('Already applied to drive');
      await this.users.grantRole(tx, userId, 'driver');
      return this.profile(userId, tx);
    });
  }

  async profile(userId: string, tx?: EntityManager): Promise<DriverProfile> {
    const found = await this.drivers.find(userId, ATTEMPTS_PER_DAY, tx);
    if (!found) throw new NotFoundException('Not a driver');
    const { attempt, retryAt, ...profile } = found;
    return { ...profile, guidance: driverGuidance({ verification: profile.verification, attempt, retryAt }) };
  }

  async earnings(userId: string, query: EarningsQuery): Promise<Earnings> {
    if (!(await this.drivers.verification(userId))) throw new NotFoundException('Not a driver');
    return { buckets: await this.drivers.earnings(userId, query) };
  }

  verification(userId: string, tx?: EntityManager): Promise<DriverVerification | undefined> {
    return this.drivers.verification(userId, tx);
  }

  // Opens a verification attempt for a driver still waiting for review. The drivers row lock serialises a driver's
  // starts; the one-open index is the backstop behind it.
  async startVerification(userId: string): Promise<DriverVerificationAttempt> {
    try {
      return await runIdempotentTx(this.db, async (tx) => {
        const verification = await this.drivers.lockVerification(tx, userId);
        if (!verification) throw new NotFoundException('Not a driver');
        if (verification !== 'pending') throw notPending(verification);
        await this.drivers.expireCaptures(tx, userId);
        const open = await this.drivers.openAttempt(tx, userId);
        if (open) throw inProgress(open);
        const retryAt = await this.drivers.retryAt(tx, userId, ATTEMPTS_PER_DAY);
        if (retryAt) {
          throw new HttpException(
            { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'VERIFICATION_ATTEMPT_LIMIT', message: 'Too many verification attempts today', retryAt },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        const { provider, livenessPrompt, status } = this.kyc.start();
        const inserted = await this.drivers.insertAttempt(tx, userId, provider, livenessPrompt, status);
        // Lock order: drivers row (locked above), attempts, then the drivers update and its outbox row
        if (status === 'approved') await this.drivers.approve(tx, userId);
        return inserted;
      }, {
        afterCommit: (attempt) => {
          if (attempt.status === 'approved') this.outbox.kick();
        },
      });
    } catch (err) {
      const constraint = (err as { constraint?: unknown }).constraint;
      if (pgErrorCode(err) !== PG_UNIQUE_VIOLATION || constraint !== 'driver_verifications_one_open_idx') throw err;
      // The failed transaction is gone; read the winner's attempt outside it
      const open = await this.drivers.openAttempt(this.db.manager, userId);
      throw open ? inProgress(open) : err;
    }
  }

  // Sends the caller's own open attempt to review. The captures are the ones already bound to it, and all three slots
  // must be there, or nothing changes. Lock order as everywhere: the drivers row, the attempt, the media.
  async submitVerification(driverId: string, attemptId: string, licenceQrText: string | undefined): Promise<DriverVerificationAttempt> {
    const notFound = () => new NotFoundException('Verification attempt not found');
    return runIdempotentTx(
      this.db,
      async (tx) => {
        const verification = await this.drivers.lockVerification(tx, driverId);
        if (!verification) throw notFound();
        if (verification !== 'pending') throw notPending(verification);
        // After the driver check, so a malformed id answers exactly like an unknown one
        if (!UUID.test(attemptId)) throw notFound();
        const submitted = await this.drivers.submit(tx, attemptId, driverId, licenceQrText ?? null);
        if (!submitted) {
          const attempt = await this.drivers.attempt(tx, attemptId, driverId);
          if (!attempt) throw notFound();
          throw new ConflictException({
            statusCode: HttpStatus.CONFLICT,
            code: 'VERIFICATION_NOT_OPEN',
            message: 'Verification attempt is not open',
            // Under our drivers lock a row still pending_capture missed on its deadline alone, which the projection's
            // now() can predate after a lock wait
            attempt: attempt.status === 'pending_capture' ? { ...attempt, status: 'expired' } : attempt,
          });
        }
        const held = await this.media.hold(tx, attemptId);
        const missing = verificationMediaSlotSchema.options.filter((slot) => !held.includes(slot));
        if (missing.length) {
          throw new ConflictException({
            statusCode: HttpStatus.CONFLICT,
            code: 'VERIFICATION_MEDIA_INCOMPLETE',
            message: 'Capture every slot before submitting',
            missing,
          });
        }
        await this.drivers.announce(tx, driverId);
        return submitted;
      },
      { afterCommit: () => this.outbox.kick() },
    );
  }

  // Booking's lock on the rider's own driver row, if they have one
  lockState(tx: EntityManager, userId: string): Promise<AdminDriverState | undefined> {
    return this.drivers.lockState(tx, userId);
  }

  // Staff views (admin); the caller checks who may read them
  adminDetail(userId: string): Promise<AdminDriverDetail | undefined> {
    return this.drivers.adminDetail(userId);
  }

  verificationHistory(
    userId: string,
    after: KeysetCursor | null,
    limit: number,
  ): Promise<(AdminDriverVerificationHistoryPage['items'][number] & { cursorAt: string })[]> {
    return this.drivers.verificationHistory(userId, after, limit);
  }

  balance(userId: string): Promise<AdminDriverBalance> {
    return this.drivers.balance(userId);
  }

  // Staff review (admin), read on the caller's manager and written inside the admin's transaction, which holds the
  // staff locks and writes the audit line. The admin kicks the outbox after its commit.
  reviewQueue(after: KeysetCursor | null, limit: number): Promise<(AdminDriverVerificationItem & { cursorAt: string })[]> {
    return this.drivers.reviewQueue(after, limit);
  }

  reviewDetail(m: EntityManager, id: string): Promise<AdminDriverVerificationDetail | undefined> {
    return this.drivers.reviewDetail(m, id);
  }

  attemptDriverId(m: EntityManager, id: string): Promise<string | undefined> {
    return this.drivers.attemptDriverId(m, id);
  }

  // Decides a submitted attempt; returns the driver's verification before it. Approval also verifies the driver, so it
  // needs them pending; a refusal only closes the attempt (the driver stays as they are and may start again). The driver
  // reads its refusalReason, never the staff note. Lock order as in startVerification: the drivers row, then the attempt.
  async decideVerification(
    tx: EntityManager,
    id: string,
    driverId: string,
    staffUserId: string,
    decision: { outcome: 'approved' } | { outcome: 'rejected'; reason: string; refusalReason: VerificationRefusalReason },
  ): Promise<DriverVerification> {
    const before = (await this.drivers.lockVerification(tx, driverId))!; // the attempt's FK keeps the row
    if (decision.outcome === 'approved' && before !== 'pending') {
      throw new ConflictException({ statusCode: HttpStatus.CONFLICT, code: 'DRIVER_NOT_PENDING', message: 'Driver is not waiting for verification', verification: before });
    }
    const [note, refusalReason] = decision.outcome === 'rejected' ? [decision.reason, decision.refusalReason] : [null, null];
    if (!(await this.drivers.decide(tx, id, driverId, decision.outcome, staffUserId, note, refusalReason))) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        code: 'VERIFICATION_NOT_SUBMITTED',
        message: 'The attempt is not waiting for a decision',
        attempt: await this.drivers.reviewDetail(tx, id),
      });
    }
    await this.media.retain(tx, id, decision.outcome);
    if (decision.outcome === 'approved') await this.drivers.approve(tx, driverId);
    else await this.drivers.announce(tx, driverId);
    return before;
  }

  // Staff hold the backing ride lock first. Release/finish and admin_stop are never visible separately.
  // The caller must cancel the corresponding work in this transaction or roll it back.
  async moveVerification(
    tx: EntityManager,
    driverId: string,
    from: readonly DriverVerification[],
    to: DriverVerification,
  ): Promise<{ before: AdminDriverState; after: AdminDriverState }> {
    const before = await this.drivers.lockState(tx, driverId);
    if (!before) throw new NotFoundException('Driver not found');
    const refuse = (code: string, message: string) => new ConflictException({ statusCode: HttpStatus.CONFLICT, code, message, ...before });
    if (!(await this.drivers.setVerification(tx, driverId, from, to))) throw refuse('DRIVER_STATE', 'Driver is not in a state this move starts from');
    let { availability } = before;
    if (to !== 'verified') {
      if (availability === 'reserved' || availability === 'on_trip') {
        const action = availability === 'reserved' ? 'release' : 'finish';
        if (!(await this.drivers.move(tx, driverId, action))) throw new Error(`locked driver could not ${action}`);
        availability = 'available';
      }
      if (availability === 'available') {
        if (!(await this.drivers.move(tx, driverId, 'admin_stop'))) throw new Error(`driver ${driverId} was not available at admin_stop`);
        availability = 'offline';
      }
    }
    await this.drivers.announce(tx, driverId);
    return { before, after: { verification: to, availability } };
  }

  async latestVerification(userId: string): Promise<DriverVerificationAttempt> {
    const attempt = await this.drivers.latestAttempt(userId);
    if (!attempt) throw new NotFoundException('No verification attempt');
    return attempt;
  }

  // Going online needs a verified driver; going offline doesn't (a suspended driver must be able to stop).
  // Asking for the state the driver is already in changes nothing, so a retried toggle never fails.
  async setOnline(userId: string, online: boolean): Promise<Availability> {
    const notVerified = (verification: DriverVerification) =>
      new ForbiddenException({ statusCode: HttpStatus.FORBIDDEN, message: 'Driver is not verified', verification });
    const target = online ? 'available' : 'offline';
    return runIdempotentTx(this.db, async (tx) => {
      const state = await this.drivers.state(userId, tx);
      if (!state) throw new NotFoundException('Not a driver');
      if (online && state.verification !== 'verified') throw notVerified(state.verification);
      if (state.availability === target) return { availability: target };
      // Going offline never checks: a driver in debt must be able to stop
      const limitMinor = this.config.DRIVER_DEBT_LIMIT_MINOR;
      if (await this.drivers.move(tx, userId, online ? 'go_online' : 'go_offline', online ? limitMinor : undefined)) {
        // A new statement, after the UPDATE: a booking it waited for is invisible to the UPDATE's own snapshot
        const rideStatus = online ? await this.drivers.passengerRideStatus(tx, userId) : undefined;
        if (rideStatus) {
          const message = 'Cancel your passenger ride or wait for it to end before going online';
          throw new ConflictException({ statusCode: HttpStatus.CONFLICT, code: 'PASSENGER_RIDE_ACTIVE', message, rideStatus });
        }
        return { availability: target };
      }
      // The move missed: a simultaneous identical request (a double tap) may have made it first, or staff suspended or
      // banned the driver since the read above
      const now = await this.drivers.state(userId, tx);
      const availability = now?.availability;
      if (availability === target) return { availability: target };
      if (online && now && now.verification !== 'verified') throw notVerified(now.verification);
      if (online && !(await this.drivers.withinDebtLimit(userId, limitMinor, tx))) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          code: 'DEBT_LIMIT',
          message: 'Driver owes more commission than the limit',
          limitMinor,
          currency: 'KHR',
        });
      }
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        message: "Can't change availability while holding an offer or on a trip",
        availability,
      });
    });
  }

  // A ride ended, inside its transaction: back to available, or offline once the commission owed is past the limit
  async endTrip(m: EntityManager, driverId: string): Promise<boolean> {
    const within = await this.drivers.withinDebtLimit(driverId, this.config.DRIVER_DEBT_LIMIT_MINOR, m);
    return this.drivers.move(m, driverId, within ? 'finish' : 'debt_stop');
  }

  // For the offer and ride changes that move a driver, inside their transaction
  move(m: EntityManager, driverId: string, action: DriverAvailabilityAction): Promise<boolean> {
    return this.drivers.move(m, driverId, action);
  }
}
