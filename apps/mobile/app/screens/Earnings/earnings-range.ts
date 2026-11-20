import type { Earnings, EarningsQuery } from '@lern/contracts';
import { phnomPenhDate } from '../../utils/phnom-penh-date-time';

const dateKey = (date: Date) => date.toISOString().slice(0, 10);

export function earningsRange(
  by: EarningsQuery['by'],
  now: number,
): EarningsQuery {
  const date = phnomPenhDate(now);
  const to = dateKey(date);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - (by === 'day' ? 6 : sinceMonday + 49));
  return { by, from: dateKey(date), to };
}

export function fillEarningsBuckets(
  { by, from, to }: EarningsQuery,
  buckets: Earnings['buckets'],
): Earnings['buckets'] {
  const byStart = new Map(buckets.map(bucket => [bucket.start, bucket]));
  const filled: Earnings['buckets'] = [];
  const date = new Date(from);
  const end = Date.parse(to);
  const step = by === 'day' ? 1 : 7;
  const zero = { amountMinor: 0, currency: 'KHR' } as const;
  while (date.getTime() <= end) {
    const start = dateKey(date);
    filled.push(
      byStart.get(start) ?? {
        start,
        rides: 0,
        fare: zero,
        commission: zero,
        earnings: zero,
      },
    );
    date.setUTCDate(date.getUTCDate() + step);
  }
  return filled.reverse();
}
