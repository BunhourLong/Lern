import { acceptStaffInviteSchema, staffPasswordSchema } from '@lern/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState, type SubmitEvent } from 'react';
import { Link, useLocation } from 'react-router';
import { ApiError } from '../auth/api';
import { strings } from '../strings/strings';
import { acceptInvite } from './api';

const copy = strings.acceptInvite;

export function AcceptInvitePage() {
  const { hash } = useLocation();
  return <InviteAcceptance key={hash} hash={hash} />;
}

function InviteAcceptance({ hash }: { hash: string }) {
  const client = useQueryClient();
  const [token] = useState(() => acceptStaffInviteSchema.shape.token.safeParse(hash.slice(1)).data ?? null);
  const [result, setResult] = useState<'success' | 'invalid' | 'conflict' | null>(null);
  const [error, setError] = useState<keyof typeof copy.errors | null>(null);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const outcome = token === null ? 'invalid' : result;
  const title = outcome ? copy[outcome].title : copy.title;
  const passwordInvalid = error === 'password' || error === 'rejected';
  const confirmationInvalid = error === 'mismatch';

  useLayoutEffect(() => {
    resultHeading.current?.focus();
  }, [outcome]);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (token === null || inFlight.current) return;

    const fields = new FormData(event.currentTarget);
    const password = staffPasswordSchema.safeParse(fields.get('password'));
    if (!password.success) {
      setError('password');
      return;
    }
    if (password.data !== fields.get('confirmation')) {
      setError('mismatch');
      return;
    }

    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      await acceptInvite(client, { token, password: password.data });
      setResult('success');
    } catch (error) {
      const status = error instanceof ApiError ? error.status : undefined;
      switch (status) {
        case 410: setResult('invalid'); break;
        case 409: setResult('conflict'); break;
        case 429: setError('rateLimited'); break;
        case 400: setError('rejected'); break;
        default: setError('generic');
      }
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <main className="auth-main">
      <title>{strings.app.title(title)}</title>
      <h1 ref={outcome ? resultHeading : undefined} tabIndex={outcome ? -1 : undefined}>{title}</h1>
      {outcome === 'success' && <Link to="/login">{strings.auth.login.title}</Link>}
      {outcome === 'invalid' && <p>{copy.invalid.message}</p>}
      {outcome === 'conflict' && (
        <p>{copy.conflict.message} <Link to="/login">{copy.conflict.signIn}</Link></p>
      )}
      {!outcome && (
        <form className="auth-form" noValidate onSubmit={(event) => void submit(event)}>
          <div>
            <label>
              {copy.password}
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                required
                aria-invalid={passwordInvalid || undefined}
                aria-describedby={passwordInvalid ? 'invite-password-hint invite-error' : 'invite-password-hint'}
              />
            </label>
            <small id="invite-password-hint">{copy.passwordHint}</small>
          </div>
          <label>
            {copy.confirmPassword}
            <input
              name="confirmation"
              type="password"
              autoComplete="new-password"
              required
              aria-invalid={confirmationInvalid || undefined}
              aria-describedby={confirmationInvalid ? 'invite-error' : undefined}
            />
          </label>
          {error && <p id="invite-error" role="alert">{copy.errors[error]}</p>}
          <button className="auth-button" type="submit" disabled={pending}>{copy.title}</button>
        </form>
      )}
    </main>
  );
}
