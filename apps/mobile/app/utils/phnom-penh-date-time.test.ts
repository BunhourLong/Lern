import { translate } from '../i18n';
import { formatPhnomPenhDateTime } from './phnom-penh-date-time';

test.each([
  ['2026-11-20T16:59:59.999Z', '20 November 2026, 23:59'],
  ['2026-11-20T17:00:00.000Z', '21 November 2026, 00:00'],
  ['2026-12-31T21:05:00.000Z', '1 January 2027, 04:05'],
])('formats %s in Phnom Penh as %s', (timestamp, expected) => {
  const t = translate.bind(undefined, 'en');
  expect(formatPhnomPenhDateTime(timestamp, t)).toBe(expected);
});

test('formats the month in Khmer', () => {
  const t = translate.bind(undefined, 'km');
  expect(formatPhnomPenhDateTime('2026-11-20T17:00:00.000Z', t)).toBe(
    '21 វិច្ឆិកា 2026, 00:00',
  );
});
