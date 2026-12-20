import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { Core } from '../../boot/core';
import { type Api, ApiError } from '../../services/api.service';
import ReceiptScreen, { type ReceiptState } from './ReceiptScreen';
import type { RatingState } from './components/ReceiptRating';

const RATING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export default function ReceiptContainer({
  rideId,
  loadReceipt,
  rate,
  appConfig,
  now = Date.now,
}: {
  rideId: string;
  loadReceipt: Api['receipt'];
  rate: Api['rate'];
  appConfig: Core['stores']['appConfig'];
  now?: () => number;
}) {
  const khrPerUsd = useStore(appConfig, state => state.khrPerUsd);
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(
    () => ({ rideId, loadReceipt, attempt }),
    [rideId, loadReceipt, attempt],
  );
  const [loaded, setLoaded] = useState<{
    request: typeof request;
    state: ReceiptState;
    rating?: RatingState;
  }>();
  const pendingRating = useRef<typeof request | null>(null);
  const isRatingOpen = useEffectEvent(
    (completedAt: string) => now() < Date.parse(completedAt) + RATING_WINDOW_MS,
  );

  useEffect(() => {
    let active = true;
    async function load() {
      let state: ReceiptState;
      try {
        const receipt = await request.loadReceipt(request.rideId);
        state = { status: 'ready', receipt };
      } catch (error) {
        state = {
          status:
            error instanceof ApiError && error.status === 0
              ? 'offline'
              : 'error',
        };
      }
      if (active) {
        setLoaded({
          request,
          state,
          rating:
            state.status === 'ready' && isRatingOpen(state.receipt.completedAt)
              ? { status: 'form', stars: 0, comment: '', sending: false }
              : undefined,
        });
      }
    }
    load();
    return () => {
      active = false;
      pendingRating.current = null;
    };
  }, [request]);

  const current = loaded?.request === request ? loaded : undefined;

  function updateRating(update: (rating: RatingState) => RatingState) {
    setLoaded(value =>
      value?.request === request && value.rating
        ? { ...value, rating: update(value.rating) }
        : value,
    );
  }

  function updateDraft(draft: { stars?: number; comment?: string }) {
    updateRating(rating =>
      rating.status === 'form' ? { ...rating, ...draft } : rating,
    );
  }

  async function submitRating() {
    const rating = current?.rating;
    if (rating?.status !== 'form' || pendingRating.current) return;

    pendingRating.current = request;
    updateRating(() => ({ ...rating, sending: true, error: undefined }));
    const { stars } = rating;
    const comment = rating.comment.trim();
    let result: RatingState;
    try {
      await rate(rideId, comment ? { stars, comment } : { stars });
      result = { status: 'saved', stars };
    } catch (error) {
      const status = error instanceof ApiError ? error.status : undefined;
      const code =
        error instanceof ApiError && status === 409
          ? (error.body as { code?: string } | null)?.code
          : undefined;
      if (code === 'ALREADY_RATED') {
        result = { status: 'alreadyRated' };
      } else if (code === 'RATING_WINDOW_CLOSED') {
        result = { status: 'closed' };
      } else {
        result = {
          ...rating,
          sending: false,
          error: status === 0 ? 'sync.offline' : 'receipt.rating.error',
        };
      }
    }
    if (pendingRating.current !== request) return;
    pendingRating.current = null;
    updateRating(() => result);
  }

  return (
    <ReceiptScreen
      state={current?.state ?? { status: 'loading' }}
      khrPerUsd={khrPerUsd}
      onRetry={() => setAttempt(previous => previous + 1)}
      rating={
        current?.rating
          ? {
              state: current.rating,
              onChooseStars: stars => updateDraft({ stars }),
              onChangeComment: comment => updateDraft({ comment }),
              onSubmit: submitRating,
            }
          : undefined
      }
    />
  );
}
