import type { ActiveRides, ActiveRidesQuery, AdminDriverState, Offer, Point, Ride } from '@lern/contracts';
import { ConflictException, HttpStatus, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { DriversService } from '../drivers/drivers.service';
import { LocationService } from '../location/location.service';
import { OutboxService } from '../outbox/outbox.service';
import { RidesService } from '../rides/rides.service';
import { roundPoint } from '../shared/geo';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { MatchingQueue, type Retry } from '../shared/queue/matching-queue';
import { searchRadiusM } from './domain/search-radius';
import { EtaProvider } from './eta.provider';
import { MATCHING_CONFIG, type MatchingConfig } from './matching.config';
import { type DriverRide, MatchingRepository } from './matching.repository';

const SWEEP_BATCH = 100;
const RECONCILE_BATCH = 100;

type ReconcileCount =
  | 'lostTimers'
  | 'staleOffers'
  | 'reservedWithoutOffer'
  | 'onTripWithoutRide'
  | 'stuckNoHeartbeat'
  | 'stuckOverCap';

const ENDED: ReadonlySet<Ride['status']> = new Set(['completed', 'cancelled', 'no_driver_found']);
// The driver side keeps exact places only while the job or the offer is still theirs to act on: an offer past its
// expiry but not swept yet is not
const coarse = <T extends { pickup: Point; dropoff: Point }>(x: T): T => ({ ...x, pickup: roundPoint(x.pickup), dropoff: roundPoint(x.dropoff) });

// Rolls an accept or decline back when the offer or the ride is no longer in a state that allows it
class NotAccepted extends Error {}

@Injectable()
export class MatchingService {
  private readonly logger = new Logger(MatchingService.name);

  constructor(
    @Inject(MATCHING_CONFIG) private readonly config: MatchingConfig,
    private readonly db: DataSource,
    private readonly drivers: DriversService,
    private readonly eta: EtaProvider,
    private readonly location: LocationService,
    private readonly offers: MatchingRepository,
    private readonly outbox: OutboxService,
    private readonly queue: MatchingQueue,
    private readonly rides: RidesService,
  ) {}

  // Does whatever the ride is due: offer it to the next driver, give up at the deadline, or end the offer of a
  // ride that stopped searching. Idempotent, so duplicate jobs are harmless. One transaction with the ride locked
  // first (lock order ride → driver → offer), so two syncs of one ride never interleave.
  async sync(rideId: string): Promise<void> {
    const offerId = await this.db.transaction(async (m) => {
      const ride = await this.rides.lockForMatching(m, rideId);
      if (!ride) return;
      if (ride.status !== 'searching') {
        const driverId = await this.offers.cancelPending(m, rideId);
        if (driverId) await this.drivers.move(m, driverId, 'release');
        return;
      }
      if (await this.offers.hasPending(m, rideId)) return;
      if (ride.elapsedS >= this.config.SEARCH_DEADLINE_SECONDS) {
        await this.rides.expire(m, rideId);
        return;
      }
      const nearest = await this.offers.nearest(m, { ...ride, rideId, radiusM: searchRadiusM(ride.elapsedS) });
      const ranked = await this.eta.rank(ride.pickup, nearest);
      const driverId = await this.offers.lockFirst(m, ranked.map((c) => c.driverId));
      const candidate = ranked.find((c) => c.driverId === driverId);
      if (!candidate) return; // the sweep tries again
      // The candidate row is locked and was available, so this can't miss
      if (!(await this.drivers.move(m, candidate.driverId, 'reserve'))) throw new Error('locked candidate not available');
      return this.offers.insert(m, rideId, candidate, this.config.OFFER_TTL_SECONDS);
    });
    this.outbox.kick();
    // Committed either way: a timer that can't be queued is the reconciler's to catch, not this sync's to fail
    if (offerId) {
      await this.queue
        .offerTimeout(offerId, this.config.OFFER_TTL_SECONDS * 1000)
        .catch((err: Error) => this.logger.warn(`timer for offer ${offerId} not queued: ${err.message}`));
    }
  }

  // The staff transaction locks the ride before moving the driver and cancelling their work.
  lockDriverRide(m: EntityManager, driverId: string) {
    return this.offers.lockDriverRide(m, driverId);
  }

  // Inside the same transaction as the restriction. Never lock a newly discovered ride under the
  // driver lock. A changed assignment or inconsistent availability needs a fresh staff decision.
  async cancelDriverWork(
    m: EntityManager, driverId: string, staffId: string, before: AdminDriverState, ride: DriverRide | undefined,
  ): Promise<string | undefined> {
    const busy = () => new ConflictException({
      statusCode: HttpStatus.CONFLICT, code: 'DRIVER_BUSY', message: 'Driver work changed or is missing. Refresh and try again.', ...before,
    });
    let redispatch: string | undefined;
    if (before.availability === 'reserved') {
      if (!ride || !(await this.offers.cancelPending(m, ride.id, driverId))) throw busy();
      if (ride.status === 'searching') redispatch = ride.id;
    } else if (before.availability === 'on_trip') {
      if (ride?.status === 'in_progress') {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT, code: 'DRIVER_IN_PROGRESS', message: 'Trip in progress. No restriction applied. Escalate to support.', ...before,
        });
      }
      if (!ride || !(await this.rides.cancelForRestriction(m, ride.id, driverId, staffId))) throw busy();
    }
    if (await this.offers.hasWork(m, driverId)) throw busy();
    return redispatch;
  }

  // The offer's timer (invariant 9). Re-checks state: an answered offer is left alone, and one that isn't due by
  // the DB clock yet (the timer's clock ran ahead) asks to run again when it is. An expired offer frees its
  // driver, tells them, and the ride moves on to the next driver.
  async expire(offerId: string): Promise<void | Retry> {
    let retryInMs: number | undefined;
    const expired = await this.db.transaction(async (m) => {
      await this.offers.lockOfferRide(m, offerId);
      const offer = await this.offers.expire(m, offerId);
      if (offer) await this.drivers.move(m, offer.driverId, 'release');
      else retryInMs = await this.offers.remainingMs(m, offerId);
      return offer;
    });
    if (!expired) return retryInMs ? { retryInMs } : undefined;
    this.outbox.kick();
    return this.sync(expired.rideId);
  }

  // One transaction, ride first (lock order ride → offer → driver): the guarded ride move, the guarded offer
  // move (invariant 3) and the driver's reserved → on_trip. Any one missing rolls back all three.
  async accept(driverId: string, offerId: string): Promise<Ride> {
    try {
      return await runIdempotentTx(this.db, async (m) => {
        const offer = await this.offers.findForDriver(m, offerId, driverId);
        if (!offer) throw new NotFoundException('Offer not found');
        // Before assign: its write of rides.driver_id FK-locks the driver row, hiding them from SKIP LOCKED matching
        if (!offer.live) throw new NotAccepted();
        const assigned = await this.rides.assign(m, driverId, offer.rideId);
        if (!assigned || !(await this.offers.accept(m, offerId, driverId))) throw new NotAccepted();
        if (!(await this.drivers.move(m, driverId, 'assign'))) throw new NotAccepted();
        return assigned;
      }, { afterCommit: () => this.outbox.kick() });
    } catch (err) {
      if (err instanceof NotAccepted) throw await this.conflict(driverId, offerId, 'accepted');
      throw err;
    }
  }

  async decline(driverId: string, offerId: string): Promise<Offer> {
    try {
      return await runIdempotentTx(this.db, async (m) => {
        await this.offers.lockOfferRide(m, offerId, driverId);
        const declined = await this.offers.decline(m, offerId, driverId);
        if (!declined) throw new NotAccepted();
        // A driver who isn't reserved has drifted; the reconciler repairs that
        await this.drivers.move(m, driverId, 'release');
        return declined;
      }, { afterCommit: (offer) => this.redispatch(offer.rideId) });
    } catch (err) {
      if (err instanceof NotAccepted) throw await this.conflict(driverId, offerId, 'declined');
      throw err;
    }
  }

  // Postcommit only. The sweep picks up any searching ride left without an offer if enqueue fails.
  redispatch(rideId: string): void {
    this.queue.sync(rideId).catch((err: Error) => this.logger.warn(`sync of ${rideId} not queued: ${err.message}`));
  }

  // One snapshot for every part: read apart, an accept committing in between loses the job from both. Reads only,
  // no locks, so no lock order and no serialization failure.
  activeRides(userId: string, ids: ActiveRidesQuery): Promise<ActiveRides> {
    return this.db.transaction('REPEATABLE READ', async (m) => {
      const { rider, driver } = await this.rides.active(m, userId);
      const offer = (await this.offers.pendingFor(m, userId)) ?? null;
      const held = await this.rides.held(m, userId, { rider: ids.riderRideId, driver: ids.driverRideId });
      const heldOffer = (ids.offerId && (await this.offers.snapshot(ids.offerId, userId, m))) || null;
      const connectivity = rider && (await this.location.connectivity(m, rider.id, this.config.DRIVER_STALE_SECONDS));
      return {
        rider,
        driver,
        offer,
        held: {
          rider: held.rider,
          driver: held.driver && ENDED.has(held.driver.status) ? coarse(held.driver) : held.driver,
          offer: heldOffer && heldOffer.id !== offer?.id ? coarse(heldOffer) : heldOffer,
        },
        connectivity,
      };
    });
  }

  // 404 unless it's the caller's offer; otherwise 409 with the offer to reconcile with
  private async conflict(driverId: string, offerId: string, verb: string): Promise<Error> {
    const offer = await this.offers.snapshot(offerId, driverId);
    if (!offer) return new NotFoundException('Offer not found');
    return new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      code: 'INVALID_TRANSITION',
      message: `Offer can't be ${verb} any more`,
      offer,
    });
  }

  // Box 7: repairs what a lost job or a bug left behind, through the same guarded moves as the normal path, and
  // flags stuck trips for an admin (M5). Each count is rows found and repaired or flagged; anything above zero is
  // logged.
  async reconcile(): Promise<Record<ReconcileCount, number>> {
    const counts = { lostTimers: 0, staleOffers: 0, reservedWithoutOffer: 0, onTripWithoutRide: 0, stuckNoHeartbeat: 0, stuckOverCap: 0 };
    for (const offerId of await this.offers.lostTimers(RECONCILE_BATCH)) {
      if (await this.safely(`expire ${offerId}`, () => this.expire(offerId))) counts.lostTimers++;
    }
    for (const rideId of await this.offers.staleOffers(RECONCILE_BATCH)) {
      if (await this.safely(`sync ${rideId}`, () => this.sync(rideId))) counts.staleOffers++;
    }
    const drifts = [
      ['reservedWithoutOffer', 'reserved', 'release'],
      ['onTripWithoutRide', 'on_trip', 'finish'],
    ] as const;
    for (const [key, state, action] of drifts) {
      for (const driverId of await this.offers.unbacked(state, RECONCILE_BATCH)) {
        const repaired = await this.safely(`${action} ${driverId}`, () =>
          this.db.transaction(
            async (m) => (await this.offers.lockIfUnbacked(m, driverId, state)) && this.drivers.move(m, driverId, action),
          ),
        );
        if (repaired) counts[key]++;
      }
    }
    await this.safely('flag stuck trips', async () => {
      const opened = await this.rides.flagStuck(this.config.STUCK_GAP_SECONDS, this.config.STUCK_CAP_SECONDS, RECONCILE_BATCH);
      counts.stuckNoHeartbeat = opened.noHeartbeat;
      counts.stuckOverCap = opened.overCap;
    });
    if (Object.values(counts).some((n) => n > 0)) this.logger.warn(`reconciler found ${JSON.stringify(counts)}`);
    return counts;
  }

  // The retry for rides nobody could take yet, and the safety net for bookings whose sync job was lost
  async sweep(): Promise<void> {
    for (const rideId of await this.offers.searchingWithoutOffer(SWEEP_BATCH)) {
      await this.safely(`sync ${rideId}`, () => this.sync(rideId));
    }
  }

  // One bad item must not stop a batch: log it and move on, the next run tries it again.
  // True unless fn threw or returned false
  private async safely(what: string, fn: () => Promise<unknown>): Promise<boolean> {
    try {
      return (await fn()) !== false;
    } catch (err) {
      this.logger.error(`${what} failed: ${(err as Error).message}`);
      return false;
    }
  }
}
