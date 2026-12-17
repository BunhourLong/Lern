import type { RideHistoryPage, RideHistoryQuery } from '@lern/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Edge } from 'react-native-safe-area-context';
import { useRefocus } from '../../hooks/use-refocus';
import { type Api, ApiError } from '../../services/api.service';
import RideHistoryScreen, { type PageError } from './RideHistoryScreen';

type History = {
  page?: RideHistoryPage;
  first?: 'loading' | 'refreshing';
  firstError?: PageError;
  more?: { pending: boolean; error?: PageError };
};

const initial: History = { first: 'loading' };
const pageError = (error: unknown): PageError =>
  error instanceof ApiError && error.status === 0 ? 'offline' : 'error';

export default function RideHistoryContainer({
  as,
  loadPage,
  edges,
  showTitle,
  onOpen,
  focused,
}: {
  as: RideHistoryQuery['as'];
  loadPage: Api['rideHistory'];
  edges?: Edge[];
  showTitle?: boolean;
  onOpen?(rideId: string): void;
  focused?: boolean;
}) {
  const [history, setHistory] = useState(initial);
  const current = useRef(initial);
  const pendingPages = useRef(new Map<string, Promise<RideHistoryPage>>());

  // Guard repeated events before React renders and ignore responses from replaced requests.
  const update = useCallback((next: History) => {
    current.current = next;
    setHistory(next);
  }, []);

  const loadFirst = useCallback(
    async (action: 'initial' | 'refresh' | 'retry') => {
      if (action !== 'initial' && current.current.first) return;
      const { page: previousPage, firstError } = current.current;
      const loading: History = {
        first: action === 'refresh' ? 'refreshing' : 'loading',
        page: action === 'refresh' ? previousPage : undefined,
        firstError:
          action === 'retry' ||
          (action === 'refresh' && previousPage?.items.length)
            ? firstError
            : undefined,
      };
      update(loading);
      try {
        const page = await loadPage(as);
        if (current.current === loading) update({ page });
      } catch (error) {
        if (current.current === loading)
          update({ page: loading.page, firstError: pageError(error) });
      }
    },
    [as, loadPage, update],
  );

  useEffect(() => {
    loadFirst('initial');
    return () => {
      current.current = initial;
    };
  }, [loadFirst]);
  useRefocus(focused, () => {
    const { page, firstError } = current.current;
    // While the error panel shows, a refocus is its retry button; a refresh would blank it.
    loadFirst(firstError && !page?.items.length ? 'retry' : 'refresh');
  });

  async function loadNext(retry = false) {
    const { page, first, firstError, more } = current.current;
    if (
      !page ||
      page.nextCursor === null ||
      first ||
      firstError ||
      more?.pending ||
      (more?.error && !retry)
    )
      return;

    const cursor = page.nextCursor;
    const loading: History = {
      page,
      more: { pending: true, error: more?.error },
    };
    update(loading);
    let pending: Promise<RideHistoryPage> | undefined;
    try {
      // A refreshed first page can return the same cursor as an older request.
      const previous = pendingPages.current.get(cursor);
      if (previous) await previous.catch(() => undefined);
      if (current.current !== loading) return;

      pending = loadPage(as, cursor);
      pendingPages.current.set(cursor, pending);
      const next = await pending;
      if (current.current === loading) {
        update({ page: { ...next, items: [...page.items, ...next.items] } });
      }
    } catch (error) {
      if (current.current === loading) {
        update({ page, more: { pending: false, error: pageError(error) } });
      }
    } finally {
      if (pending) pendingPages.current.delete(cursor);
    }
  }

  const { page, first, firstError, more } = history;
  const refreshError = page?.items.length ? firstError : undefined;
  return (
    <RideHistoryScreen
      as={as}
      edges={edges}
      showTitle={showTitle}
      items={page?.items}
      loading={first === 'loading'}
      refreshing={first === 'refreshing'}
      firstError={refreshError ? undefined : firstError}
      refreshError={refreshError}
      loadingMore={more?.pending}
      moreError={more?.error}
      onOpen={onOpen}
      onRefresh={() => loadFirst('refresh')}
      onRetryFirst={() => loadFirst('retry')}
      onEndReached={
        page?.nextCursor != null && !first && !firstError && !more?.error
          ? () => loadNext()
          : undefined
      }
      onRetryFooter={
        refreshError ? () => loadFirst('refresh') : () => loadNext(true)
      }
    />
  );
}
