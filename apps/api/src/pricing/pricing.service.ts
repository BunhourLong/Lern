import type { CreateQuote, Quote } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { peekIdempotentReplay, runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { commission, fare } from './domain/fare';
import { type BookableQuote, PricingRepository } from './pricing.repository';
import { RouteProvider } from './route.provider';
import { SurgeService } from './surge.service';

const QUOTE_TTL_SECONDS = 300;

@Injectable()
export class PricingService {
  constructor(
    private readonly db: DataSource,
    private readonly pricing: PricingRepository,
    private readonly routes: RouteProvider,
    private readonly surge: SurgeService,
  ) {}

  async quote(riderId: string, input: CreateQuote): Promise<Quote> {
    // A retried quote answers from its receipt without calling OSRM or Redis again
    const replay = await peekIdempotentReplay<Quote>(this.db);
    if (replay.hit) return replay.value;
    // HTTP and Redis first, outside the transaction: neither call holds a connection. Both are bounded and fall back
    // (straight line, 1.0x), so neither can fail the quote. Card and surge are snapshots.
    const [route, surgeBp] = await Promise.all([
      this.routes.route(input.pickup, input.dropoff),
      this.surge.surgeBp(input.vehicleType, input.pickup),
    ]);
    return runIdempotentTx(this.db, async (tx) => {
      const card = await this.pricing.activeCard(tx, input.vehicleType);
      const price = fare(card, route, surgeBp);
      const { id, expiresAt } = await this.pricing.insertQuote(tx, riderId, input, route, price, surgeBp, card.id, QUOTE_TTL_SECONDS);
      return { id, vehicleType: input.vehicleType, distanceM: route.distanceM, fare: price.fare, expiresAt: expiresAt.toISOString() };
    });
  }

  // With the commission a ride on it owes: the quote's lines at its own card's rate, never the active card's
  async findQuote(
    m: EntityManager,
    riderId: string,
    quoteId: string,
  ): Promise<(Omit<BookableQuote, 'breakdown' | 'commissionBp'> & { commission: { bp: number; minor: number } }) | undefined> {
    const row = await this.pricing.findForRider(m, riderId, quoteId);
    if (!row) return undefined;
    const { breakdown, commissionBp, ...quote } = row;
    return { ...quote, commission: { bp: commissionBp, minor: commission(breakdown, commissionBp) } };
  }
}
