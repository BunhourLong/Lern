import type { useT } from '../../i18n';

export function formatOfferDistance(
  distanceM: number,
  t: ReturnType<typeof useT>,
): string {
  if (distanceM < 1000)
    return t('driverOffer.distance.m', { distance: distanceM });
  const distance = (Math.round(distanceM / 100) / 10).toFixed(1);
  return t('driverOffer.distance.km', { distance });
}
