import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';

const token = 'a'.repeat(41) + '_-';
const password = 'a new staff password';
const invalidMessage = 'This invite link is invalid or has expired. Ask the person who invited you for a new one.';
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected API request'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderAt(path = '/invite#' + token) {
  const client = new QueryClient();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const { container } = render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return { client, container, router };
}

function fillForm(newPassword = password, confirmation = newPassword) {
  const passwordInput = screen.getByLabelText<HTMLInputElement>('New password');
  const confirmInput = screen.getByLabelText<HTMLInputElement>('Confirm password');
  fireEvent.change(passwordInput, { target: { value: newPassword } });
  fireEvent.change(confirmInput, { target: { value: confirmation } });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Set password' });
  return { passwordInput, confirmInput, submit };
}

function expectAlertFor(input: HTMLInputElement, alert: HTMLElement) {
  expect(alert.id).not.toBe('');
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(input.getAttribute('aria-describedby')?.split(/\s+/)).toContain(alert.id);
}

function expectFocusedHeading(name: string) {
  const heading = screen.getByRole('heading', { level: 1, name });
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(heading);
}

test.each(['', '#too-short', '#' + 'a'.repeat(42) + '+'])('rejects missing or malformed token %s without fetch', (hash) => {
  renderAt('/invite' + hash);

  expect(screen.getByText(invalidMessage)).toBeDefined();
  expectFocusedHeading('Invite link unavailable');
  expect(screen.queryByLabelText('New password')).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('submits the new token when the invite hash changes', async () => {
  const nextToken = 'b'.repeat(43);
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const { router } = renderAt();
  fillForm();

  await act(() => router.navigate('/invite#' + nextToken));
  fireEvent.click(fillForm().submit);

  await screen.findByRole('heading', { name: 'Your account is ready' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][1]?.body).toBe(JSON.stringify({ token: nextToken, password }));
});

test('opens the form when an invalid hash is replaced with a valid invite hash', async () => {
  const { router } = renderAt('/invite#too-short');
  expect(screen.getByText(invalidMessage)).toBeDefined();

  await act(() => router.navigate('/invite#' + token));

  expect(screen.getByLabelText('New password')).toBeDefined();
  expect(screen.queryByText(invalidMessage)).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('shows and links the password length hint before submission', () => {
  renderAt();

  const input = screen.getByLabelText('New password');
  const hint = screen.getByText('12 to 128 characters.');
  expect(hint.id).not.toBe('');
  expect(input.getAttribute('aria-describedby')?.split(/\s+/)).toContain(hint.id);
});

test('opens the public form while signed out and accepts the invite once without exposing the token', async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
  const { client, container, router } = renderAt();
  const { passwordInput, confirmInput, submit } = fillForm();
  const expectTokenPrivate = () => {
    expect(container.innerHTML).not.toContain(token);
    expect(container.querySelector('input[type="hidden"]')).toBeNull();
    expect(Object.entries(localStorage)).toEqual([]);
    expect(Object.entries(sessionStorage)).toEqual([]);
    expect(client.getQueryCache().getAll()).toEqual([]);
    expect(client.getMutationCache().getAll()).toEqual([]);
  };

  expect(document.title).toBe('Set password – Lern Admin');
  expect(passwordInput.autocomplete).toBe('new-password');
  expect(confirmInput.autocomplete).toBe('new-password');
  expect(fetchMock).not.toHaveBeenCalled();
  expectTokenPrivate();

  await act(() => {
    fireEvent.click(submit);
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    return Promise.resolve();
  });

  expect(submit.disabled).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  const headers = new Headers(init?.headers);
  expect(url).toBe('/admin/invites/accept');
  expect(init?.method).toBe('POST');
  expect(init?.body).toBe(JSON.stringify({ token, password }));
  expect(headers.get('Content-Type')).toBe('application/json');
  expect(headers.get('Idempotency-Key')).toBeNull();
  expect(headers.get('X-CSRF-Token')).toBeNull();
  expectTokenPrivate();

  respond(new Response(null, { status: 204 }));
  await screen.findByRole('heading', { name: 'Your account is ready' });
  expectFocusedHeading('Your account is ready');
  expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
  expect(screen.queryByLabelText('New password')).toBeNull();
  expect(router.state.location.search).toBe('');
  expect(router.state.location.hash).toBe('#' + token);
  expectTokenPrivate();
});

test('announces a short password and a mismatch on their respective fields without fetching', () => {
  renderAt();
  const { passwordInput, confirmInput, submit } = fillForm('short');

  fireEvent.click(submit);

  const passwordAlert = screen.getByRole('alert');
  expect(passwordAlert.textContent).toMatch(/12/);
  expectAlertFor(passwordInput, passwordAlert);
  const hint = screen.getByText('12 to 128 characters.');
  expect(passwordInput.getAttribute('aria-describedby')?.split(/\s+/)).toContain(hint.id);

  fillForm(password, 'a different staff password');
  fireEvent.click(submit);

  const confirmationAlert = screen.getByRole('alert');
  expect(confirmationAlert.textContent).toBe('Passwords do not match.');
  expectAlertFor(confirmInput, confirmationAlert);
  expect(passwordInput.getAttribute('aria-invalid')).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('shows and focuses the invalid result after HTTP 410', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 410 }));
  renderAt();

  fireEvent.click(fillForm().submit);

  await screen.findByText(invalidMessage);
  expectFocusedHeading('Invite link unavailable');
  expect(screen.queryByLabelText('New password')).toBeNull();
});

test('shows and focuses the existing account result after HTTP 409', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 409 }));
  renderAt();

  fireEvent.click(fillForm().submit);

  const link = await screen.findByRole('link', { name: 'Sign in instead.' });
  expect(link.getAttribute('href')).toBe('/login');
  expect(link.parentElement?.textContent).toBe('A staff account with this email already exists. Sign in instead.');
  expectFocusedHeading('Staff account already exists');
  expect(screen.queryByLabelText('New password')).toBeNull();
});

test.each([
  [429, 'Too many attempts. Try again later.'],
  [400, 'The password was not accepted.'],
  [500, 'Something went wrong. Try again.'],
  [null, 'Something went wrong. Try again.'],
])('keeps the form usable after HTTP %s (null represents a network error)', async (status, message) => {
  if (status === null) {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  } else {
    fetchMock.mockResolvedValueOnce(Response.json({ message: 'Internal error detail', retryAfter: 60 }, { status }));
  }
  renderAt();
  const { passwordInput, confirmInput, submit } = fillForm();

  fireEvent.click(submit);

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe(message);
  if (status === 400) expectAlertFor(passwordInput, alert);
  expect(submit.disabled).toBe(false);
  expect(passwordInput.value).toBe(password);
  expect(confirmInput.value).toBe(password);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  fireEvent.click(submit);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  await screen.findByRole('heading', { name: 'Your account is ready' });
});
