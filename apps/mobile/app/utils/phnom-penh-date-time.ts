import type { useT } from '../i18n';

const months = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

export function formatPhnomPenhDateTime(
  timestamp: string,
  t: ReturnType<typeof useT>,
): string {
  // Phnom Penh stays at UTC+7. Read UTC fields from the shifted timestamp.
  const local = new Date(Date.parse(timestamp) + 7 * 60 * 60 * 1000);
  const hours = String(local.getUTCHours()).padStart(2, '0');
  const minutes = String(local.getUTCMinutes()).padStart(2, '0');
  return t('date.dateTime', {
    day: local.getUTCDate(),
    month: t(`date.month.${months[local.getUTCMonth()]}`),
    year: local.getUTCFullYear(),
    time: `${hours}:${minutes}`,
  });
}
