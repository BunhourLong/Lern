import type {
  ApplyDriver,
  Availability,
  DriverAvailabilityAction,
  DriverProfile,
  DriverVerification,
  DriverVerificationAttempt,
  Earnings,
  EarningsQuery,
} from '@lern/contracts';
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
import { OutboxService } from '../outbox/outbox.service';
import { UsersService } from '../users/users.service';
import { DRIVERS_CONFIG, type DriversConfig } from './drivers.config';
import { DriversRepository } from './drivers.repository';
import { KycProvider } from './kyc.provider';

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

@Injectable()
export class DriversService {
  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversRepository,
    private readonly users: UsersService,
    private readonly kyc: KycProvider,
    private readonly outbox: OutboxService,
    @Inject(DRIVERS_CONFIG) private readonly config: DriversConfig,
  ) {}

  // Profile and role in one transaction: never a driver row without the role, or the reverse
  async apply(userId: string, input: ApplyDriver): Promise<DriverProfile> {
    const profile = await this.db.transaction(async (tx) => {
      const created = await this.drivers.insert(tx, userId, input);
      if (created) await this.users.grantRole(tx, userId, 'driver');
      return created;
    });
    if (!profile) throw new ConflictException('Already applied to drive');
    return profile;
  }

  async profile(userId: string): Promise<DriverProfile> {
    const profile = await this.drivers.find(userId);
    if (!profile) throw new NotFoundException('Not a driver');
    return profile;
  }

  async earnings(userId: string, query: EarningsQuery): Promise<Earnings> {
    if (!(await this.drivers.verification(userId))) throw new NotFoundException('Not a driver');
    return { buckets: await this.drivers.earnings(userId, query) };
  }

  verification(userId: string): Promise<DriverVerification | undefined> {
    return this.drivers.verification(userId);
  }

  // Opens a verification attempt for a driver still waiting for review. The drivers row lock serialises a driver's
  // starts; the one-open index is the backstop behind it.
  async startVerification(userId: string): Promise<DriverVerificationAttempt> {
    let attempt: DriverVerificationAttempt;
    try {
      attempt = await this.db.transaction(async (tx) => {
        const verification = await this.drivers.lockVerification(tx, userId);
        if (!verification) throw new NotFoundException('Not a driver');
        if (verification !== 'pending') {
          throw new ConflictException({
            statusCode: HttpStatus.CONFLICT,
            code: 'VERIFICATION_NOT_OPEN',
            message: 'Driver is not waiting for verification',
            verification,
          });
        }
        await this.drivers.expireCaptures(tx, userId);
        const open = await this.drivers.openAttempt(tx, userId);
        if (open) throw inProgress(open);
        if ((await this.drivers.attemptsInLastDay(tx, userId)) >= ATTEMPTS_PER_DAY) {
          throw new HttpException(
            { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'VERIFICATION_ATTEMPT_LIMIT', message: 'Too many verification attempts today' },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        const { provider, livenessPrompt, status } = this.kyc.start();
        const inserted = await this.drivers.insertAttempt(tx, userId, provider, livenessPrompt, status);
        // Lock order: drivers row (locked above), attempts, then the drivers update and its outbox row
        if (status === 'approved') await this.drivers.approve(tx, userId);
        return inserted;
      });
    } catch (err) {
      const constraint = (err as { constraint?: unknown }).constraint;
      if (pgErrorCode(err) !== PG_UNIQUE_VIOLATION || constraint !== 'driver_verifications_one_open_idx') throw err;
      // The failed transaction is gone; read the winner's attempt outside it
      const open = await this.drivers.openAttempt(this.db.manager, userId);
      throw open ? inProgress(open) : err;
    }
    if (attempt.status === 'approved') this.outbox.kick();
    return attempt;
  }

  async latestVerification(userId: string): Promise<DriverVerificationAttempt> {
    const attempt = await this.drivers.latestAttempt(userId);
    if (!attempt) throw new NotFoundException('No verification attempt');
    return attempt;
  }

  // Going online needs a verified driver; going offline doesn't (a suspended driver must be able to stop).
  // Asking for the state the driver is already in changes nothing, so a retried toggle never fails.
  async setOnline(userId: string, online: boolean): Promise<Availability> {
    const state = await this.drivers.state(userId);
    if (!state) throw new NotFoundException('Not a driver');
    if (online && state.verification !== 'verified') {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        message: 'Driver is not verified',
        verification: state.verification,
      });
    }
    const target = online ? 'available' : 'offline';
    if (state.availability === target) return { availability: target };
    // Going offline never checks: a driver in debt must be able to stop
    const limitMinor = this.config.DRIVER_DEBT_LIMIT_MINOR;
    if (await this.drivers.move(this.db.manager, userId, online ? 'go_online' : 'go_offline', online ? limitMinor : undefined)) {
      return { availability: target };
    }
    // The move missed: a simultaneous identical request (a double tap) may have made it first
    const availability = (await this.drivers.state(userId))?.availability;
    if (availability === target) return { availability: target };
    if (online && !(await this.drivers.withinDebtLimit(userId, limitMinor))) {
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
