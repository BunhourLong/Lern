import { staffLoginSchema } from '@lern/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Navigate } from 'react-router';
import { strings } from '../strings/strings';
import { ApiError, login, setSession } from './api';
import { SessionFeedback, useSession } from './session';

export function LoginPage() {
  const client = useQueryClient();
  const session = useSession();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const copy = strings.auth.login;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const credentials = staffLoginSchema.safeParse({ email: form.get('email'), password: form.get('password') });
    if (!credentials.success) {
      setError(copy.invalidCredentials);
      return;
    }

    setError('');
    setPending(true);
    try {
      const result = await login(client, credentials.data);
      if (result.status === 'authenticated') {
        await setSession(client, { staff: result.staff, csrfToken: result.csrfToken });
        return;
      }

      const url = new URL(result.redirectUrl);
      if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost')) {
        window.location.assign(result.redirectUrl);
        return;
      }
      setError(copy.failed);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setError(copy.invalidCredentials);
      else if (error instanceof ApiError && error.status === 429) setError(copy.rateLimited);
      else setError(copy.failed);
    } finally {
      setPending(false);
    }
  }

  if (session.data === undefined) return <SessionFeedback session={session} />;
  if (session.data) return <Navigate to="/" replace />;

  return (
    <main className="auth-main">
      <title>{strings.app.title(copy.title)}</title>
      <h1>{copy.title}</h1>
      <form className="auth-form" onSubmit={(event) => void submit(event)}>
        <label>
          {copy.email}
          <input name="email" type="email" autoComplete="username" maxLength={254} required />
        </label>
        <label>
          {copy.password}
          <input name="password" type="password" autoComplete="current-password" maxLength={128} required />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="auth-button" type="submit" disabled={pending}>{copy.title}</button>
      </form>
    </main>
  );
}
