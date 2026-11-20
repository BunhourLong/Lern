import type { Earnings } from '@lern/contracts';
import { earningsRange, fillEarningsBuckets } from './earnings-range';

const zero = { amountMinor: 0, currency: 'KHR' } as const;
const earned: Earnings['buckets'][number] = {
  start: '2027-01-01',
  rides: 1,
  fare: { ...zero, amountMinor: 30000 },
  commission: { ...zero, amountMinor: 5100 },
  earnings: { ...zero, amountMinor: 24900 },
};

test('fills seven days newest first across a year boundary and places a bucket by start', () => {
  const range = earningsRange('day', Date.parse('2027-01-01T18:00:00Z'));
  expect(range).toEqual({ by: 'day', from: '2026-12-27', to: '2027-01-02' });
  const buckets = fillEarningsBuckets(range, [earned]);
  expect(buckets.map(bucket => bucket.start)).toEqual([
    '2027-01-02',
    '2027-01-01',
    '2026-12-31',
    '2026-12-30',
    '2026-12-29',
    '2026-12-28',
    '2026-12-27',
  ]);
  expect(buckets[1]).toEqual(earned);
  expect(buckets.filter(bucket => bucket.start !== earned.start)).toEqual(
    [
      '2027-01-02',
      '2026-12-31',
      '2026-12-30',
      '2026-12-29',
      '2026-12-28',
      '2026-12-27',
    ].map(start => ({
      start,
      rides: 0,
      fare: zero,
      commission: zero,
      earnings: zero,
    })),
  );
});

test('rolls over at midnight in Phnom Penh', () => {
  expect(earningsRange('day', Date.parse('2026-11-20T16:59:59.999Z')).to).toBe(
    '2026-11-20',
  );
  expect(earningsRange('day', Date.parse('2026-11-20T17:00:00.000Z')).to).toBe(
    '2026-11-21',
  );
});

test.each([
  ['day', '2026-12-30', 7],
  ['week', '2027-01-06', 8],
] as const)(
  'ignores a %s bucket starting on %s outside its slots',
  (by, start, count) => {
    const range = earningsRange(by, Date.parse('2027-01-06T00:00:00Z'));
    const buckets = fillEarningsBuckets(range, [{ ...earned, start }]);

    expect(buckets).toHaveLength(count);
    expect(buckets.map(bucket => bucket.start)).not.toContain(start);
  },
);

test.each([
  ['2027-01-03', '2026-11-09', '2026-12-28'],
  ['2027-01-04', '2026-11-16', '2027-01-04'],
  ['2027-01-06', '2026-11-16', '2027-01-04'],
])(
  'fills eight Monday starts for a week range ending on %s',
  (to, from, latest) => {
    const range = earningsRange('week', Date.parse(to));
    expect(range).toEqual({ by: 'week', from, to });
    const starts = fillEarningsBuckets(range, []).map(bucket => bucket.start);
    const mondays = [
      '2027-01-04',
      '2026-12-28',
      '2026-12-21',
      '2026-12-14',
      '2026-12-07',
      '2026-11-30',
      '2026-11-23',
      '2026-11-16',
      '2026-11-09',
    ];
    const first = mondays.indexOf(latest);
    expect(starts).toEqual(mondays.slice(first, first + 8));
  },
);
