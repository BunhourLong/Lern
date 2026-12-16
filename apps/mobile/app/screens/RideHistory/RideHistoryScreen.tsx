import type { RideHistoryItem, RideHistoryQuery } from '@lern/contracts';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
} from 'react-native';
import type { Edge } from 'react-native-safe-area-context';
import { makeStyles, opacity, spacing, touch, useTheme } from '@theme';
import { Button } from '../../components/Button';
import { Screen } from '../../components/Screen';
import { Text } from '../../components/Text';
import { useInteraction } from '../../hooks/use-interaction';
import { useT } from '../../i18n';
import { formatFare } from '../../utils/trip-format';
import { formatPhnomPenhDateTime } from '../../utils/phnom-penh-date-time';

export type PageError = 'offline' | 'error';

type Props = {
  as: RideHistoryQuery['as'];
  edges?: Edge[];
  showTitle?: boolean;
  items?: RideHistoryItem[];
  loading: boolean;
  refreshing: boolean;
  firstError?: PageError;
  refreshError?: PageError;
  loadingMore?: boolean;
  moreError?: PageError;
  onOpen?(rideId: string): void;
  onRefresh(): void;
  onRetryFirst(): void;
  onEndReached?(): void;
  onRetryFooter(): void;
};

export default function RideHistoryScreen({
  as,
  edges,
  showTitle = true,
  items,
  loading,
  refreshing,
  firstError,
  refreshError,
  loadingMore,
  moreError,
  onOpen,
  onRefresh,
  onRetryFirst,
  onEndReached,
  onRetryFooter,
}: Props) {
  const t = useT();
  const interact = useInteraction();
  const s = useStyles();
  const { colors } = useTheme();
  const loadingLabel = t('rideHistory.loading');
  const retryLabel = t('common.retry');
  const footerError = refreshError ?? moreError;
  const footerErrorKey = refreshError
    ? 'rideHistory.error'
    : 'rideHistory.moreError';

  return (
    <Screen edges={edges} padded={false}>
      <FlatList
        testID="ride-history-list"
        data={items}
        contentContainerStyle={s.content}
        keyExtractor={item => item.id}
        contentInsetAdjustmentBehavior="automatic"
        alwaysBounceVertical
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
            progressBackgroundColor={colors.surface}
          />
        }
        onEndReached={onEndReached}
        onEndReachedThreshold={0.2}
        ListHeaderComponent={
          showTitle ? <Text role="title">{t('tab.activity')}</Text> : undefined
        }
        ListEmptyComponent={
          firstError ? (
            <View style={s.message}>
              <Text accessibilityLiveRegion="polite">
                {t(
                  firstError === 'offline'
                    ? 'sync.offline'
                    : 'rideHistory.error',
                )}
              </Text>
              <Button
                label={retryLabel}
                variant="secondary"
                onPress={onRetryFirst}
                loading={loading}
              />
            </View>
          ) : loading ? (
            <View style={s.message}>
              <Text accessibilityLiveRegion="polite">{loadingLabel}</Text>
            </View>
          ) : !refreshing ? (
            <View style={s.message}>
              <Text role="bodyStrong">
                {t(`rideHistory.empty.title.${as}`)}
              </Text>
              <Text tone="muted">{t(`rideHistory.empty.body.${as}`)}</Text>
            </View>
          ) : undefined
        }
        ListFooterComponent={
          footerError ? (
            <View style={s.message}>
              <Text role="caption" accessibilityLiveRegion="polite">
                {t(footerError === 'offline' ? 'sync.offline' : footerErrorKey)}
              </Text>
              <Button
                label={retryLabel}
                variant="ghost"
                onPress={onRetryFooter}
                loading={refreshError ? refreshing : loadingMore}
              />
            </View>
          ) : loadingMore ? (
            <ActivityIndicator
              style={s.progress}
              color={colors.primary}
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel={loadingLabel}
              accessibilityState={{ busy: true }}
            />
          ) : undefined
        }
        renderItem={({ item }) => {
          // The history endpoint returns finished rides only.
          const status = item.status as
            | 'completed'
            | 'cancelled'
            | 'no_driver_found';
          const date = formatPhnomPenhDateTime(item.createdAt, t);
          const statusLabel = t(`rideHistory.status.${status}`);
          const vehicle = t(`driverApply.${item.vehicleType}`);
          const fare = formatFare(item.fare, t);
          const label = [date, statusLabel, vehicle, fare].join(', ');
          const open = status === 'completed' ? onOpen : undefined;
          const content = (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={s.row}
            >
              <View style={s.details}>
                <Text role="bodyStrong">{date}</Text>
                <Text tone="muted">{statusLabel}</Text>
              </View>
              <View style={s.amount}>
                <View style={s.fare}>
                  <Text role="bodyStrong" style={s.rightAligned}>
                    {fare}
                  </Text>
                  <Text tone="muted" style={s.rightAligned}>
                    {vehicle}
                  </Text>
                </View>
                {open && <Text tone="muted">›</Text>}
              </View>
            </View>
          );
          return open ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityHint={t('rideHistory.openReceipt')}
              onPress={() => {
                if (interact()) open(item.id);
              }}
              style={({ pressed }) => [s.target, pressed && s.pressed]}
            >
              {content}
            </Pressable>
          ) : (
            <View accessible accessibilityLabel={label}>
              {content}
            </View>
          );
        }}
      />
    </Screen>
  );
}

const useStyles = makeStyles(t => ({
  content: { padding: spacing.md },
  message: {
    paddingVertical: spacing.md,
    gap: spacing.xs,
    alignItems: 'flex-start',
  },
  progress: { marginVertical: spacing.md },
  row: {
    paddingVertical: spacing.md,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: t.colors.border,
  },
  details: { flexGrow: 1, flexShrink: 1 },
  amount: {
    marginLeft: 'auto',
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  fare: { flexShrink: 1 },
  rightAligned: { textAlign: 'right' },
  target: { minHeight: touch.min, minWidth: touch.min },
  pressed: { opacity: opacity.pressed },
}));
