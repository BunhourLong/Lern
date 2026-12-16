import { staffMfaCallbackSchema, type StaffMfaCallback } from '@lern/contracts';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { strings } from '../strings/strings';
import { exchangeMfa, setSession } from './api';

// Duo state is single-use. Share the exchange across effect replays and visits in this page load.
const exchanges = new Map<string, Promise<boolean>>();

function completeMfa(client: QueryClient, input: StaffMfaCallback) {
  let exchange = exchanges.get(input.state);
  if (!exchange) {
    exchange = exchangeMfa(client, input)
      .then((session) => setSession(client, session))
      .then(() => true, () => false);
    exchanges.set(input.state, exchange);
  }
  return exchange;
}

export function MfaCallbackPage() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const input = staffMfaCallbackSchema.safeParse({ state: params.get('state'), code: params.get('duo_code') }).data;
  const { state, code } = input ?? {};
  const [failedState, setFailedState] = useState<string>();
  const copy = strings.auth.callback;

  useEffect(() => {
    if (!state || !code) return;
    let active = true;

    void completeMfa(client, { state, code }).then((success) => {
      if (!active) return;
      if (success) void navigate('/', { replace: true });
      else setFailedState(state);
    });

    return () => { active = false; };
  }, [client, state, code, navigate]);

  return (
    <main className="auth-main">
      <title>{strings.app.title(copy.title)}</title>
      <h1>{copy.title}</h1>
      {!input || failedState === state ? (
        <>
          <p role="alert">{copy.failed}</p>
          <Link to="/login" replace>{copy.back}</Link>
        </>
      ) : <p role="status">{copy.pending}</p>}
    </main>
  );
}
