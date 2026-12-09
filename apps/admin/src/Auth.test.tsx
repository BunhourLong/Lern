import { focusManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from './App';
import { meKey } from './auth/api';
import { strings } from './strings/strings';

const email = 'staff@lern.example';
const password = 'staff password';
const me = {
  staff: { id: '123e4567-e89b-42d3-a456-426614174000', email, displayName: 'Staff', isSuperAdmin: false, permissions: [] },
  csrfToken: 'staff-csrf-token',
};
const state = 'a'.repeat(40);
const fetchMock = vi.fn<typeof fetch>();
const unauthenticated = () => new Response(null, { status: 401 });

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected API request'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

function renderAt(path: string, client = new QueryClient()) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return router;
}

async function submitLogin() {
  fireEvent.change(await screen.findByLabelText('Email'), { target: { value: email } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

function expectRequest(index: number, path: string, method: 'GET' | 'POST', body?: object, csrf?: string) {
  const [url, init] = fetchMock.mock.calls[index - 1] ?? [];
  expect(url).toBe(path);
  expect(init?.method).toBe(method);
  expect(init?.credentials).toBe('same-origin');
  const headers = new Headers(init?.headers);
  expect(headers.get('Content-Type')).toBe(body ? 'application/json' : null);
  expect(headers.get('X-CSRF-Token')).toBe(csrf ?? null);
  expect(init?.body).toBe(body ? JSON.stringify(body) : undefined);
}

test('signs in with dev MFA and opens home', async () => {
  fetchMock.mockResolvedValueOnce(unauthenticated()).mockResolvedValueOnce(Response.json({ status: 'authenticated', ...me }));
  const router = renderAt('/login');

  await submitLogin();

  await screen.findByRole('heading', { name: strings.home.title });
  expect(router.state.location.pathname).toBe('/');
  expectRequest(1, '/admin/auth/me', 'GET');
  expectRequest(2, '/admin/auth/login', 'POST', { email, password });
});

test.each([
  [401, 'Email or password is incorrect.'],
  [429, 'Too many sign-in attempts. Try again later.'],
])('shows a generic sign-in alert for HTTP %i', async (status, message) => {
  fetchMock.mockResolvedValueOnce(unauthenticated()).mockResolvedValueOnce(
    Response.json({ message: 'Private API error detail' }, { status }),
  );
  const router = renderAt('/login');

  await submitLogin();

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(router.state.location.pathname).toBe('/login');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test.each(['https://duo.example/authorize', 'http://localhost:8080/authorize'])(
  'sends the browser to the permitted MFA URL %s',
  async (redirectUrl) => {
    const assign = vi.fn();
    vi.stubGlobal('window', Object.create(window, { location: { value: { assign } } }));
    fetchMock.mockResolvedValueOnce(unauthenticated()).mockResolvedValueOnce(Response.json({ status: 'mfa_required', redirectUrl }));
    renderAt('/login');

    await submitLogin();

    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(redirectUrl));
  },
);

test.each(['javascript:alert(1)', 'http://duo.example/authorize'])(
  'refuses the unsafe MFA URL %s',
  async (redirectUrl) => {
    const assign = vi.fn();
    vi.stubGlobal('window', Object.create(window, { location: { value: { assign } } }));
    fetchMock.mockResolvedValueOnce(unauthenticated()).mockResolvedValueOnce(Response.json({ status: 'mfa_required', redirectUrl }));
    renderAt('/login');

    await submitLogin();

    expect((await screen.findByRole('alert')).textContent).toBe('Sign-in failed. Try again.');
    expect(assign).not.toHaveBeenCalled();
  },
);

test('posts the Duo callback once under StrictMode and replaces it with home', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(me));
  const client = new QueryClient();
  client.setQueryData(['probe'], 'previous session data');
  client.setQueryData(meKey, null);
  const meQuery = client.getQueryCache().find({ queryKey: meKey });
  const router = renderAt(`/mfa/callback?state=${state}&duo_code=duo%2Bcode`, client);

  await screen.findByRole('heading', { name: strings.home.title });
  expectRequest(1, '/admin/auth/mfa/callback', 'POST', { state, code: 'duo+code' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe('/');
  expect(router.state.location.search).toBe('');
  expect(router.state.historyAction).toBe('REPLACE');
  expect(client.getQueryData(['probe'])).toBeUndefined();
  expect(client.getQueryData(meKey)).toEqual(me);
  expect(client.getQueryCache().find({ queryKey: meKey })).toBe(meQuery);
});

test('shows a failed Duo exchange once under StrictMode and stays on the callback', async () => {
  const state = 'b'.repeat(40);
  fetchMock.mockImplementation(() => Promise.resolve(unauthenticated()));
  const router = renderAt(`/mfa/callback?state=${state}&duo_code=expired`);

  expect((await screen.findByRole('alert')).textContent).toBe(strings.auth.callback.failed);
  expect(screen.getByRole('link', { name: strings.auth.callback.back }).getAttribute('href')).toBe('/login');
  expect(router.state.location.pathname).toBe('/mfa/callback');
  expectRequest(1, '/admin/auth/mfa/callback', 'POST', { state, code: 'expired' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('preserves a signed-in session when a stale Duo callback fails', async () => {
  const client = new QueryClient();
  client.setQueryData(meKey, me);
  fetchMock.mockResolvedValueOnce(unauthenticated());
  const router = renderAt(`/mfa/callback?state=${'c'.repeat(40)}&duo_code=expired`, client);

  fireEvent.click(await screen.findByRole('link', { name: strings.auth.callback.back }));

  await screen.findByRole('heading', { name: strings.home.title });
  expect(router.state.location.pathname).toBe('/');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test.each(['', '?duo_code=code', `?state=${state}`])('shows a callback error with missing parameters %s', async (search) => {
  renderAt(`/mfa/callback${search}`);

  expect((await screen.findByRole('alert')).textContent).toBe('Verification failed. Sign in again.');
  expect(screen.getByRole('link', { name: 'Back to sign in' }).getAttribute('href')).toBe('/login');
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each(['/', '/no-such-page'])('guards %s while checking the session and redirects on 401', async (path) => {
  let answer: (response: Response) => void = () => {};
  fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const client = new QueryClient();
  client.setQueryData(['probe'], 'previous session data');
  const router = renderAt(path, client);
  const meQuery = client.getQueryCache().find({ queryKey: meKey });

  expect(screen.getByRole('status').textContent).toBe('Checking your session…');
  expect(screen.queryByRole('banner')).toBeNull();
  answer(unauthenticated());

  await screen.findByRole('heading', { name: 'Sign in' });
  expect(router.state.location.pathname).toBe('/login');
  expectRequest(1, '/admin/auth/me', 'GET');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(client.getQueryData(['probe'])).toBeUndefined();
  expect(client.getQueryData(meKey)).toBeNull();
  expect(client.getQueryCache().find({ queryKey: meKey })).toBe(meQuery);
});

test.each([
  { title: 'retains data for the same staff', id: me.staff.id, cached: 'previous session data' },
  { title: 'drops data after a staff switch', id: '123e4567-e89b-42d3-a456-426614174001', cached: undefined },
])('$title when focus refreshes the session', async ({ id, cached }) => {
  const client = new QueryClient();
  client.setQueryData(meKey, me);
  client.setQueryData(['probe'], 'previous session data');
  const meQuery = client.getQueryCache().find({ queryKey: meKey });
  const refreshed = { staff: { ...me.staff, id }, csrfToken: 'refreshed-csrf-token' };
  fetchMock.mockResolvedValueOnce(Response.json(refreshed));
  renderAt('/', client);

  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });

  await waitFor(() => expect(client.getQueryData(meKey)).toEqual(refreshed));
  expectRequest(1, '/admin/auth/me', 'GET');
  expect(client.getQueryData(['probe'])).toBe(cached);
  expect(client.getQueryCache().find({ queryKey: meKey })).toBe(meQuery);
});

test('shows a session check error after one HTTP 403 without retrying', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 403 })));
  renderAt('/', client);

  expect((await screen.findByRole('alert')).textContent).toBe(strings.auth.checkFailed);
  expectRequest(1, '/admin/auth/me', 'GET');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('retries a malformed session response on request and opens home', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ staff: me.staff })).mockResolvedValueOnce(Response.json(me));
  const router = renderAt('/');

  expect((await screen.findByRole('alert')).textContent).toBe(strings.auth.checkFailed);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: strings.auth.retry }));

  await screen.findByRole('heading', { name: strings.home.title });
  expect(router.state.location.pathname).toBe('/');
  expectRequest(2, '/admin/auth/me', 'GET');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('uses the session check failure message in the document title', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ staff: me.staff }));
  renderAt('/');

  await screen.findByRole('alert');
  expect(document.title).toBe(strings.app.title(strings.auth.checkFailed));
});

test('redirects an already signed-in visit to login to home', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(me));
  const router = renderAt('/login');

  await screen.findByRole('heading', { name: strings.home.title });
  expect(router.state.location.pathname).toBe('/');
  expectRequest(1, '/admin/auth/me', 'GET');
});

test('logs out with CSRF, clears the whole query cache, and returns to login', async () => {
  const client = new QueryClient();
  const otherKey = ['staff-directory'];
  client.setQueryData(otherKey, []);
  fetchMock.mockResolvedValueOnce(Response.json(me)).mockResolvedValueOnce(new Response(null, { status: 204 }));
  fetchMock.mockImplementation(() => Promise.resolve(unauthenticated()));
  const router = renderAt('/', client);

  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));

  await screen.findByRole('heading', { name: 'Sign in' });
  expect(router.state.location.pathname).toBe('/login');
  expectRequest(2, '/admin/auth/logout', 'POST', undefined, me.csrfToken);
  expect(client.getQueryData(otherKey)).toBeUndefined();
});

test('shows a sign-out failure and re-enables the button when offline', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(me)).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const router = renderAt('/');
  const button = await screen.findByRole('button', { name: strings.auth.logout.action });
  onlineManager.setOnline(false);

  fireEvent.click(button);

  expect((await screen.findByRole('alert')).textContent).toBe(strings.auth.logout.failed);
  expect(button).toHaveProperty('disabled', false);
  expect(router.state.location.pathname).toBe('/');
  expectRequest(2, '/admin/auth/logout', 'POST', undefined, me.csrfToken);
});

test('clears the session and its cached data on a mid-session 401', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(me)).mockResolvedValueOnce(unauthenticated());
  const client = new QueryClient();
  client.setQueryData(['probe'], 'previous session data');
  const router = renderAt('/', client);
  const meQuery = client.getQueryCache().find({ queryKey: meKey });

  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));

  await screen.findByRole('heading', { name: 'Sign in' });
  expect(router.state.location.pathname).toBe('/login');
  expectRequest(2, '/admin/auth/logout', 'POST', undefined, me.csrfToken);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(['probe'])).toBeUndefined();
  expect(client.getQueryData(meKey)).toBeNull();
  expect(client.getQueryCache().find({ queryKey: meKey })).toBe(meQuery);
});

test('shows a sign-in error when the response fails the contract', async () => {
  fetchMock.mockResolvedValueOnce(unauthenticated()).mockResolvedValueOnce(
    Response.json({ status: 'authenticated', staff: me.staff }),
  );
  const router = renderAt('/login');

  await submitLogin();

  expect((await screen.findByRole('alert')).textContent).toBe('Sign-in failed. Try again.');
  expect(router.state.location.pathname).toBe('/login');
});
