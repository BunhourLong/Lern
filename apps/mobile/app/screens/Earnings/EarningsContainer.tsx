import type {
  Earnings,
  EarningsQuery,
  RideHistoryQuery,
} from '@lern/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Edge } from 'react-native-safe-area-context';
import { useRefocus } from '../../hooks/use-refocus';
import { type Api, ApiError } from '../../services/api.service';
import EarningsScreen from './EarningsScreen';
import { earningsRange, fillEarningsBuckets } from './earnings-range';

type Period = EarningsQuery['by'];
type Load = {
  by: Period;
  buckets?: Earnings['buckets'];
  pending?: 'loading' | 'refreshing';
  error?: 'offline' | 'error';
};
const initial: Load = { by: 'day', pending: 'loading' };

export default function EarningsContainer({
  loadEarnings,
  showRiderHistory,
  onOpenHistory,
  edges,
  now = Date.now,
  focused,
}: {
  loadEarnings: Api['earnings'];
  showRiderHistory: boolean;
  onOpenHistory(as: RideHistoryQuery['as']): void;
  edges?: Edge[];
  now?: () => number;
  focused?: boolean;
}) {
  const [state, setState] = useState(initial);
  const current = useRef(initial);

  const load = useCallback(
    async (by: Period, action: 'load' | 'refresh' | 'retry') => {
      const previous = current.current;
      const keep = action !== 'load';
      const refreshing = action === 'refresh' || (keep && !!previous.buckets);
      const pending: Load = {
        by,
        pending: refreshing ? 'refreshing' : 'loading',
        buckets: keep ? previous.buckets : undefined,
        error: keep ? previous.error : undefined,
      };
      current.current = pending;
      setState(pending);

      let next: Load;
      try {
        const range = earningsRange(by, now());
        const { buckets } = await loadEarnings(range);
        next = { by, buckets: fillEarningsBuckets(range, buckets) };
      } catch (error) {
        next = {
          by,
          buckets: pending.buckets,
          error:
            error instanceof ApiError && error.status === 0
              ? 'offline'
              : 'error',
        };
      }
      if (current.current === pending) {
        current.current = next;
        setState(next);
      }
    },
    [loadEarnings, now],
  );

  useEffect(() => {
    load(current.current.by, 'load');
  }, [load]);
  useRefocus(focused, () => {
    if (!current.current.pending) load(current.current.by, 'refresh');
  });

  return (
    <EarningsScreen
      edges={edges}
      {...state}
      onSelect={by => {
        if (by !== current.current.by) load(by, 'load');
      }}
      onRefresh={() => load(current.current.by, 'refresh')}
      onRetry={() => load(current.current.by, 'retry')}
      showRiderHistory={showRiderHistory}
      onOpenHistory={onOpenHistory}
    />
  );
}
