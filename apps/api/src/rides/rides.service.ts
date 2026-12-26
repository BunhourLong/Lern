import {
  type ActiveRides,
  type AdminDriverRatingsPage,
  type AdminDriverRidesPage,
  type AdminDriverVerificationListQuery,
  type AdminRideDetail,
  type AdminRideDispute,
  type AdminRideDisputeListQuery,
  type AdminRideDisputesPage,
  type AdminRideFlag,
  type AdminRideFlagListQuery,
  type AdminRideFlagsPage,
  type CancelReason,
  DRIVER_RESTRICTED_REASON,
  type CreateRating,
  type Rating,
  type Receipt,
  type Ride,
  type RideAction,
  type RideHistoryPage,
  type RideHistoryQuery,
  rideTransition,
} from '@lern/contracts';
import {
  ConflictException,
  GoneException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, type EntityManager, QueryFailedError } from 'typeorm';
import { OutboxService } from '../outbox/outbox.service';
import { PricingService } from '../pricing/pricing.service';
import { DriversService } from '../drivers/drivers.service';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { bigintCursorIdSchema, decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from '../shared/pagination/cursor';
import { MatchingQueue } from '../shared/queue/matching-queue';
import { type MatchableRide, RidesRepository, type RideSide } from './rides.repository';

const CONFLICTS: Record<string, string> = {
  rides_quote_id_key: 'Quote already booked',
  rides_one_active_per_rider: 'Rider already has an active ride',
  rides_one_active_per_driver: 'Driver already has an active ride',
};

// Same shape as the INVALID_TRANSITION 409 in move(): clients branch on `code`
function refused(code: string, message: string): ConflictException {
  return new ConflictException({ statusCode: HttpStatus.CONFLICT, code, message });
}

// The guarded write matched nothing: rolls back the key's claim, then reads outside the transaction say why
class Missed extends Error {}

// Maps a unique violation the schema uses to decide a race onto a 409; anything else is rethrown
function conflict(err: unknown): unknown {
  const constraint = err instanceof QueryFailedError ? (err.driverError as { constraint?: string }).constraint : undefined;
  return constraint && CONFLICTS[constraint] ? new ConflictException(CONFLICTS[constraint]) : err;
}

@Injectable()
export class RidesService {
  private readonly logger = new Logger(RidesService.name);

  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversService,
    private readonly matching: MatchingQueue,
    private readonly outbox: OutboxService,
    private readonly pricing: PricingService,
    private readonly rides: RidesRepository,
  ) {}

  // The quote is immutable, so reading it before the insert is safe; the uniques decide the races
  async book(riderId: string, quoteId: string): Promise<Ride> {
    try {
      return await runIdempotentTx(this.db, async (tx) => {
        const quote = await this.pricing.findQuote(tx, riderId, quoteId);
        if (!quote) throw new NotFoundException('Quote not found');
        if (quote.expired) throw new GoneException('Quote expired, request a new one');
        // Row lock, held to commit: going online waits for it, then sees this ride (DriversService.setOnline)
        const availability = (await this.drivers.lockState(tx, riderId))?.availability;
        if (availability && availability !== 'offline') {
          const message = 'Finish any offer or trip and go offline before booking a ride';
          throw new ConflictException({ statusCode: HttpStatus.CONFLICT, code: 'DRIVER_NOT_OFFLINE', message, availability });
        }
        return this.rides.insert(tx, riderId, { quoteId, ...quote });
      }, {
        afterCommit: (ride) => {
          this.outbox.kick();
          this.match(ride.id);
        },
      });
    } catch (err) {
      throw conflict(err);
    }
  }

  // An accepted offer assigns its ride, inside matching's transaction (which kicks the outbox after commit).
  // Throws 409 if the driver already has an active ride (invariant 2).
  async assign(m: EntityManager, driverId: string, rideId: string): Promise<Ride | undefined> {
    try {
      return await this.rides.transition(driverId, rideId, 'driver', 'accept', rideTransition('accept', 'driver')!, undefined, m);
    } catch (err) {
      throw conflict(err);
    }
  }

  // Staff already hold the ride and driver locks. Availability, audit and the kick belong to their caller.
  async cancelForRestriction(m: EntityManager, rideId: string, driverId: string, staffId: string): Promise<boolean> {
    const t = rideTransition('cancel', 'admin')!;
    return !!(await this.rides.transition(driverId, rideId, 'admin', 'cancel', t, DRIVER_RESTRICTED_REASON, m, staffId));
  }

  // arrive → start → complete, each only by the ride's assigned driver
  step(driverId: string, rideId: string, action: Extract<RideAction, 'arrive' | 'start' | 'complete'>): Promise<Ride> {
    return this.move(driverId, rideId, ['driver'], action);
  }

  // Either side may cancel, each from its own statuses (contracts table). Accept never assigns a ride's own
  // rider, so the caller is on at most one side and at most one of the two guarded UPDATEs can match.
  async cancel(userId: string, rideId: string, reason: CancelReason): Promise<Ride> {
    return this.move(userId, rideId, ['rider', 'driver'], 'cancel', reason, () => this.match(rideId)); // ends its pending offer
  }

  // The insert decides the common case; on a miss the reads say why. Ratings are final: a repeat is a 409, not an update.
  async rate(userId: string, rideId: string, body: CreateRating): Promise<Rating> {
    try {
      return await runIdempotentTx(this.db, async (tx) => {
        const rated = await this.rides.insertRating(tx, userId, rideId, body);
        if (!rated) throw new Missed();
        return rated;
      });
    } catch (err) {
      if (!(err instanceof Missed)) throw err;
    }
    // Only a participant gets a reason; anyone else can't tell the ride exists
    const mine = await this.rides.findForParticipant(rideId, userId);
    if (!mine) throw new NotFoundException('Ride not found');
    if (await this.rides.hasRating(rideId, userId)) throw refused('ALREADY_RATED', 'You already rated this ride');
    if (mine.status !== 'completed') throw refused('RIDE_NOT_COMPLETED', 'Only a completed ride can be rated');
    throw refused('RATING_WINDOW_CLOSED', 'Ratings close 7 days after the ride completes');
  }

  // The query decides; on a miss the reads say why, as in rate(). Only a participant gets a reason.
  async receipt(userId: string, rideId: string): Promise<Receipt> {
    const receipt = await this.rides.receipt(rideId, userId);
    if (receipt) return receipt;
    const mine = await this.rides.findForParticipant(rideId, userId);
    if (!mine) throw new NotFoundException('Ride not found');
    throw refused('RIDE_NOT_COMPLETED', 'Only a completed ride has a receipt');
  }

  // Matching's read of a ride, locked for the rest of its transaction
  lockForMatching(m: EntityManager, rideId: string): Promise<MatchableRide | undefined> {
    return this.rides.lockForMatching(m, rideId);
  }

  // The search deadline passed (invariant 1: guarded, by the system), inside matching's transaction.
  // The caller kicks the outbox after commit.
  async expire(m: EntityManager, rideId: string): Promise<boolean> {
    const t = rideTransition('expire', 'system')!;
    return (await this.rides.transition(null, rideId, 'system', 'expire', t, undefined, m)) !== undefined;
  }

  // Not awaited and never fails the request: the ride is committed, and a lost job is the sweep's to catch
  private match(rideId: string): void {
    this.matching.sync(rideId).catch((err: Error) => this.logger.warn(`sync of ${rideId} not queued: ${err.message}`));
  }

  private async move(
    userId: string,
    rideId: string,
    actors: readonly ('rider' | 'driver')[],
    action: RideAction,
    cancelReason?: CancelReason,
    afterCommit?: () => void,
  ): Promise<Ride> {
    // One transaction for every side tried: a missed guarded UPDATE changes nothing, and the key is claimed once
    try {
      return await runIdempotentTx(this.db, async (m) => {
        for (const actor of actors) {
          const t = rideTransition(action, actor);
          if (!t) throw new Error(`No ${action} transition for ${actor}`);
          const moved = await this.rides.transition(userId, rideId, actor, action, t, cancelReason, m);
          if (!moved) continue;
          // A ride that ends frees its driver (or ends their shift past the debt limit). A driver who isn't on_trip
          // has drifted: the move misses, the ride change still stands, and the reconciler repairs the driver.
          if (moved.driverId && (moved.status === 'completed' || moved.status === 'cancelled')) {
            await this.drivers.endTrip(m, moved.driverId);
          }
          return moved;
        }
        throw new Missed();
      }, {
        afterCommit: () => {
          this.outbox.kick();
          afterCommit?.();
        },
      });
    } catch (err) {
      if (!(err instanceof Missed)) throw conflict(err);
    }
    // Only a participant gets the snapshot to reconcile with; anyone else can't tell the ride exists
    const mine = await this.rides.findForParticipant(rideId, userId);
    if (!mine) throw new NotFoundException('Ride not found');
    throw new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      code: 'INVALID_TRANSITION',
      message: `Ride can't ${action} from its current status`,
      ride: mine,
    });
  }

  // Finished rides only (active ones come from active()). The query's WHERE decides ownership; the DTO drops any
  // owner parameter in the URL before it gets here.
  async history(userId: string, query: RideHistoryQuery, maxAgeDays: number | null = null): Promise<RideHistoryPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    // One row past the page says whether there is a next page
    const rows = await this.rides.history(userId, query.as, after, query.limit + 1, maxAgeDays);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it, as it strips driverId from a ride
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  // Staff view of one side's rides (admin, which checks the permission and passes its window). The current ride is read
  // first, then the finished page, one after the other: a ride ending in between shows twice, never not at all.
  async staffRides(userId: string, side: RideSide, query: AdminDriverVerificationListQuery, maxAgeDays: number | null): Promise<AdminDriverRidesPage> {
    const [current] = await this.rides.history(userId, side, null, 1, maxAgeDays, 'active');
    return { current: current ?? null, ...(await this.history(userId, { ...query, as: side }, maxAgeDays)) };
  }

  // Staff view of the ratings a person got on one side
  async staffRatings(userId: string, side: RideSide, query: AdminDriverVerificationListQuery): Promise<AdminDriverRatingsPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    const [summary, rows] = await Promise.all([
      this.rides.ratingSummary(userId, side),
      this.rides.ratings(userId, side, after, query.limit + 1),
    ]);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // rideId and cursorAt aren't in the item schema: the serializer strips them
    return { ...summary, items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.rideId }) : null };
  }

  // One ride as staff may read it. Unknown, outside the window and the caller's own all answer the same 404.
  async staffDetail(rideId: string, ownUserId: string | null, maxAgeDays: number | null): Promise<AdminRideDetail> {
    const ride = await this.rides.staffDetail(rideId, ownUserId, maxAgeDays);
    if (!ride) throw new NotFoundException('Ride not found');
    return ride;
  }

  async staffPlaces(rideId: string, ownUserId: string | null, maxAgeDays: number | null): Promise<Pick<Ride, 'pickup' | 'dropoff'>> {
    const places = await this.rides.staffPlaces(rideId, ownUserId, maxAgeDays);
    if (!places) throw new NotFoundException('Ride not found');
    return places;
  }

  // Stuck-trip flags as staff may read them; the same window and own-ride rule as staffDetail
  async staffFlags(query: AdminRideFlagListQuery, ownUserId: string | null, maxAgeDays: number | null): Promise<AdminRideFlagsPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, bigintCursorIdSchema);
    const rows = await this.rides.staffFlags(query, ownUserId, maxAgeDays, after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  async staffFlag(flagId: string, ownUserId: string | null, maxAgeDays: number | null, tx?: EntityManager): Promise<AdminRideFlag> {
    const flag = await this.rides.staffFlag(flagId, ownUserId, maxAgeDays, tx);
    if (!flag) throw new NotFoundException('Flag not found');
    return flag;
  }

  // False: nothing changed (already resolved, or not the caller's to see); staffFlag says which
  resolveStaffFlag(
    tx: EntityManager,
    flagId: string,
    staffId: string,
    reason: string,
    ownUserId: string | null,
    maxAgeDays: number | null,
  ): Promise<boolean> {
    return this.rides.resolveStaffRecord(tx, 'ride_flags', flagId, staffId, reason, ownUserId, maxAgeDays);
  }

  // Disputes as staff may read them; the same rule again
  async staffDisputes(query: AdminRideDisputeListQuery, ownUserId: string | null, maxAgeDays: number | null): Promise<AdminRideDisputesPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    const rows = await this.rides.staffDisputes(query, ownUserId, maxAgeDays, after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  async staffDispute(disputeId: string, ownUserId: string | null, maxAgeDays: number | null, tx?: EntityManager): Promise<AdminRideDispute> {
    const dispute = await this.rides.staffDispute(disputeId, ownUserId, maxAgeDays, tx);
    if (!dispute) throw new NotFoundException('Dispute not found');
    return dispute;
  }

  async openStaffDispute(
    tx: EntityManager,
    rideId: string,
    staffId: string,
    description: string,
    ownUserId: string | null,
    maxAgeDays: number | null,
  ): Promise<string> {
    const id = await this.rides.openStaffDispute(tx, rideId, staffId, description, ownUserId, maxAgeDays);
    if (!id) throw new NotFoundException('Ride not found');
    return id;
  }

  // False: as for resolveStaffFlag; staffDispute says which
  resolveStaffDispute(
    tx: EntityManager,
    disputeId: string,
    staffId: string,
    reason: string,
    ownUserId: string | null,
    maxAgeDays: number | null,
  ): Promise<boolean> {
    return this.rides.resolveStaffRecord(tx, 'ride_disputes', disputeId, staffId, reason, ownUserId, maxAgeDays);
  }

  async get(userId: string, rideId: string): Promise<Ride> {
    const ride = await this.rides.findForParticipant(rideId, userId);
    if (!ride) throw new NotFoundException('Ride not found');
    return ride;
  }

  // Read in the caller's tx, one statement after another: m is one connection
  async active(m: EntityManager, userId: string): Promise<Pick<ActiveRides, 'rider' | 'driver'>> {
    const rider = await this.rides.findActive(m, userId, 'rider_id');
    const driver = await this.rides.findActive(m, userId, 'driver_id');
    return { rider: rider ?? null, driver: driver ?? null };
  }

  // The named rides in whatever state they are in; null = not named, unknown or not the caller's on that side
  async held(m: EntityManager, userId: string, ids: { rider?: string; driver?: string }) {
    const rider = ids.rider && (await this.rides.findOnSide(m, ids.rider, userId, 'rider_id'));
    const driver = ids.driver && (await this.rides.findOnSide(m, ids.driver, userId, 'driver_id'));
    return { rider: rider || null, driver: driver || null };
  }

  // For the reconciler: flags opened this run, by reason
  async flagStuck(gapS: number, capS: number, limit: number): Promise<{ noHeartbeat: number; overCap: number }> {
    const reasons = await this.rides.flagStuck(gapS, capS, limit);
    return { noHeartbeat: reasons.filter((r) => r === 'no_heartbeat').length, overCap: reasons.filter((r) => r === 'over_cap').length };
  }
}
