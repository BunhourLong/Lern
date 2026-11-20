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

// Phnom Penh stays at UTC+7. Read UTC fields from the shifted timestamp.
export const phnomPenhDate = (timestamp: number) =>
  new Date(timestamp + 7 * 60 * 60 * 1000);

export function formatDayMonth(date: string, t: ReturnType<typeof useT>) {
  const utc = new Date(date);
  return t('date.dayMonth', {
    day: utc.getUTCDate(),
    month: t(`date.month.${months[utc.getUTCMonth()]}`),
  });
}

export function formatPhnomPenhDateTime(
  timestamp: string,
  t: ReturnType<typeof useT>,
): string {
  const local = phnomPenhDate(Date.parse(timestamp));
  const hours = String(local.getUTCHours()).padStart(2, '0');
  const minutes = String(local.getUTCMinutes()).padStart(2, '0');
  return t('date.dateTime', {
    day: local.getUTCDate(),
    month: t(`date.month.${months[local.getUTCMonth()]}`),
    year: local.getUTCFullYear(),
    time: `${hours}:${minutes}`,
  });
}
