import { translate } from '../../i18n';
import { formatOfferDistance } from './offer-format';

const t = translate.bind(undefined, 'en');

test.each([
  [0, '0 m'],
  [850, '850 m'],
  [999, '999 m'],
  [1000, '1.0 km'],
  [1150, '1.2 km'],
])('formats %i metres as %s', (distanceM, expected) => {
  expect(formatOfferDistance(distanceM, t)).toBe(expected);
});
