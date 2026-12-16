import type {
  Earnings,
  EarningsQuery,
  RideHistoryQuery,
} from '@lern/contracts';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import type { Edge } from 'react-native-safe-area-context';
import {
  makeStyles,
  opacity,
  outlineWidth,
  radius,
  spacing,
  touch,
  useTheme,
} from '@theme';
import { Button } from '../../components/Button';
import { ListRow } from '../../components/ListRow';
import { Screen } from '../../components/Screen';
import { Text } from '../../components/Text';
import { useInteraction } from '../../hooks/use-interaction';
import { useT } from '../../i18n';
import { formatFare } from '../../utils/trip-format';
import { formatDayMonth } from '../../utils/phnom-penh-date-time';

const periods = ['day', 'week'] as const;

export default function EarningsScreen({
  by,
  buckets,
  pending,
  error,
  edges,
  onSelect,
  onRefresh,
  onRetry,
  showRiderHistory,
  onOpenHistory,
}: {
  by: EarningsQuery['by'];
  buckets?: Earnings['buckets'];
  pending?: 'loading' | 'refreshing';
  error?: 'offline' | 'error';
  edges?: Edge[];
  onSelect(by: EarningsQuery['by']): void;
  onRefresh(): void;
  onRetry(): void;
  showRiderHistory: boolean;
  onOpenHistory(as: RideHistoryQuery['as']): void;
}) {
  const t = useT();
  const s = useStyles();
  const interact = useInteraction();
  const { colors } = useTheme();
  const historyRoles: RideHistoryQuery['as'][] = showRiderHistory
    ? ['driver', 'rider']
    : ['driver'];

  return (
    <Screen edges={edges} padded={false}>
      <ScrollView
        testID="earnings-scroll"
        contentContainerStyle={s.content}
        contentInsetAdjustmentBehavior="automatic"
        alwaysBounceVertical
        refreshControl={
          <RefreshControl
            refreshing={pending === 'refreshing'}
            onRefresh={onRefresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
            progressBackgroundColor={colors.surface}
          />
        }
      >
        <Text role="title">{t('tab.earnings')}</Text>
        <View>
          {historyRoles.map(as => {
            const title = t(`rideHistory.title.${as}`);
            return (
              <Pressable
                key={as}
                accessibilityRole="button"
                accessibilityLabel={title}
                onPress={() => {
                  if (interact()) onOpenHistory(as);
                }}
                style={({ pressed }) => pressed && s.pressed}
              >
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                >
                  <ListRow title={title} chevron />
                </View>
              </Pressable>
            );
          })}
        </View>
        <View accessibilityRole="tablist" style={s.tabs}>
          {periods.map(period => {
            const selected = by === period;
            const label = t(`earnings.${period}`);
            return (
              <Pressable
                key={period}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                onPress={() => {
                  if (interact()) onSelect(period);
                }}
                style={({ pressed }) => [
                  s.tab,
                  selected && s.selected,
                  pressed && s.pressed,
                ]}
              >
                <Text role="button" centered style={selected && s.selectedText}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {pending === 'loading' && !error && (
          <ActivityIndicator
            color={colors.primary}
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel={t('earnings.loading')}
            accessibilityState={{ busy: true }}
          />
        )}
        {buckets && (
          <View>
            {buckets.map(bucket => {
              const dayMonth = formatDayMonth(bucket.start, t);
              const date =
                by === 'week'
                  ? t('earnings.weekOf', { date: dayMonth })
                  : dayMonth;
              const trips = t(
                bucket.rides === 1 ? 'earnings.trip.one' : 'earnings.trip.other',
                { count: bucket.rides },
              );
              const amount = formatFare(bucket.earnings, t);
              const fare = t('earnings.fare', {
                amount: formatFare(bucket.fare, t),
              });
              const commission = t('earnings.commission', {
                amount: formatFare(bucket.commission, t),
              });
              const label = [
                date,
                trips,
                t('earnings.amount', { amount }),
                fare,
                commission,
              ].join(', ');

              return (
                <View
                  key={bucket.start}
                  accessible
                  accessibilityLabel={label}
                  style={s.bucket}
                >
                  <View
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                  >
                    <View style={s.bucketTop}>
                      <View style={s.bucketDate}>
                        <Text role="bodyStrong">{date}</Text>
                        <Text tone="muted">{trips}</Text>
                      </View>
                      <Text role="bodyStrong" style={s.amount}>
                        {amount}
                      </Text>
                    </View>
                    <Text role="caption" tone="muted">
                      {fare} · {commission}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        )}
        {error && (
          <View style={s.message}>
            <Text accessibilityLiveRegion="polite">
              {t(error === 'offline' ? 'sync.offline' : 'earnings.error')}
            </Text>
            <Button
              label={t('common.retry')}
              variant="secondary"
              loading={!!pending}
              onPress={onRetry}
            />
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}

const useStyles = makeStyles(t => ({
  content: { gap: spacing.md, padding: spacing.md },
  tabs: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  tab: {
    flexGrow: 1,
    flexBasis: 'auto',
    justifyContent: 'center',
    minHeight: touch.min,
    minWidth: touch.min,
    padding: spacing.sm,
    borderRadius: radius.md,
    borderColor: t.colors.border,
    borderWidth: outlineWidth,
  },
  selected: {
    backgroundColor: t.colors.primary,
    borderColor: t.colors.primary,
  },
  selectedText: { color: t.colors.onPrimary },
  pressed: { opacity: opacity.pressed },
  bucket: {
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: t.colors.border,
  },
  bucketTop: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  bucketDate: { flexGrow: 1, flexShrink: 1 },
  amount: { marginLeft: 'auto', flexShrink: 1, textAlign: 'right' },
  message: { alignItems: 'flex-start', gap: spacing.xs },
}));
