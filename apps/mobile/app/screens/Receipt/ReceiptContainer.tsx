import { useEffect, useMemo, useState } from 'react';
import { useStore } from 'zustand';
import type { Core } from '../../boot/core';
import { type Api, ApiError } from '../../services/api.service';
import ReceiptScreen, { type ReceiptState } from './ReceiptScreen';

export default function ReceiptContainer({
  rideId,
  loadReceipt,
  appConfig,
}: {
  rideId: string;
  loadReceipt: Api['receipt'];
  appConfig: Core['stores']['appConfig'];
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
  }>();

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
      if (active) setLoaded({ request, state });
    }
    load();
    return () => {
      active = false;
    };
  }, [request]);

  return (
    <ReceiptScreen
      state={loaded?.request === request ? loaded.state : { status: 'loading' }}
      khrPerUsd={khrPerUsd}
      onRetry={() => setAttempt(current => current + 1)}
    />
  );
}
