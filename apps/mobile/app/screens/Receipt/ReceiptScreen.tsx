import type { ComponentProps } from 'react';
import type { Receipt } from '@lern/contracts';
import { View } from 'react-native';
import { makeStyles, spacing } from '@theme';
import { Button } from '../../components/Button';
import { ListRow } from '../../components/ListRow';
import { Screen } from '../../components/Screen';
import { Text } from '../../components/Text';
import { useT } from '../../i18n';
import { formatFare } from '../../utils/trip-format';
import { formatPhnomPenhDateTime } from '../../utils/phnom-penh-date-time';
import { approxUsd } from '../../utils/usd';
import { ReceiptRating } from './components/ReceiptRating';

export type ReceiptState =
  | { status: 'loading' | 'offline' | 'error' }
  | { status: 'ready'; receipt: Receipt };

export default function ReceiptScreen({
  state,
  khrPerUsd,
  onRetry,
  rating,
}: {
  state: ReceiptState;
  khrPerUsd: number | null;
  onRetry(): void;
  rating?: ComponentProps<typeof ReceiptRating>;
}) {
  const t = useT();
  const s = useStyles();

  if (state.status !== 'ready') {
    const loading = state.status === 'loading';
    const message = loading
      ? 'receipt.loading'
      : state.status === 'offline'
      ? 'sync.offline'
      : 'receipt.error';
    return (
      <Screen scroll edges={['left', 'right', 'bottom']}>
        <View style={s.message}>
          <Text accessibilityLiveRegion="polite">{t(message)}</Text>
          {!loading && (
            <Button
              label={t('common.retry')}
              variant="secondary"
              onPress={onRetry}
            />
          )}
        </View>
      </Screen>
    );
  }

  const {
    completedAt,
    vehicleType,
    lines,
    total,
    distanceM,
    durationS,
    driver,
  } = state.receipt;
  const totalLabel = t('receipt.total');
  const totalAmount = formatFare(total, t);
  const usd =
    total.currency === 'KHR' && khrPerUsd !== null
      ? approxUsd(total.amountMinor, khrPerUsd)
      : undefined;
  const totalAccessibilityLabel = [totalLabel, totalAmount, usd]
    .filter(Boolean)
    .join(', ');
  const tenthsKm = Math.floor(distanceM / 100) + Number(distanceM % 100 >= 50);
  const km = `${Math.floor(tenthsKm / 10)}.${tenthsKm % 10}`;
  const minutes = Math.floor(durationS / 60) + Number(durationS % 60 >= 30);

  return (
    <Screen scroll edges={['left', 'right', 'bottom']}>
      <View style={s.content}>
        <View style={s.header}>
          <Text role="bodyStrong">
            {formatPhnomPenhDateTime(completedAt, t)}
          </Text>
          <Text tone="muted">{t(`driverApply.${vehicleType}`)}</Text>
        </View>
        <View>
          <ListRow
            title={t('receipt.trip')}
            value={formatFare(lines.trip, t)}
          />
          {lines.surge.amountMinor > 0 && (
            <ListRow
              title={t('receipt.surge')}
              value={formatFare(lines.surge, t)}
            />
          )}
          <ListRow
            title={t('receipt.bookingFee')}
            value={formatFare(lines.bookingFee, t)}
          />
          <View accessible accessibilityLabel={totalAccessibilityLabel}>
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={s.total}
            >
              <Text role="bodyStrong" style={s.totalLabel}>
                {totalLabel}
              </Text>
              <View style={s.totalAmount}>
                <Text role="bodyStrong" style={s.rightAligned}>
                  {totalAmount}
                </Text>
                {usd && (
                  <Text tone="muted" style={s.rightAligned}>
                    {usd}
                  </Text>
                )}
              </View>
            </View>
          </View>
        </View>
        <View style={s.metrics}>
          <Text tone="muted" style={s.metric}>
            {t('receipt.distance', { km })}
          </Text>
          <Text tone="muted" style={s.metric}>
            {t('receipt.duration', { minutes })}
          </Text>
        </View>
        {driver && (
          <View>
            <ListRow
              title={t('receipt.commission')}
              value={formatFare(driver.commission, t)}
            />
            <ListRow
              title={t('receipt.earnings')}
              value={formatFare(driver.earnings, t)}
            />
          </View>
        )}
        {rating && <ReceiptRating {...rating} />}
      </View>
    </Screen>
  );
}

const useStyles = makeStyles(() => ({
  message: { alignItems: 'flex-start', gap: spacing.sm },
  content: { gap: spacing.lg },
  header: { paddingHorizontal: spacing.md },
  total: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  totalLabel: { flexShrink: 1 },
  totalAmount: { marginLeft: 'auto', flexShrink: 1 },
  rightAligned: { textAlign: 'right' },
  metrics: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
  },
  metric: { flexShrink: 1 },
}));
