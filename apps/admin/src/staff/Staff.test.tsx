import { IDEMPOTENCY_KEY_HEADER, type AdminPermission, type StaffAccountDetail } from '@lern/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey, setSession } from '../auth/api';
import { strings } from '../strings/strings';
import { staffDetailKey, staffListKey } from './api';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const csrf = 'staff-csrf-token';
const sessionId = '123e4567-e89b-42d3-a456-426614174002';
const date = '2026-12-09T08:00:00.000Z';
const account: StaffAccountDetail = {
  id: '123e4567-e89b-42d3-a456-426614174001',
  email: 'dara@lern.example',
  displayName: 'Dara Sok',
  status: 'active',
  isSuperAdmin: true,
  linkedUserId: '123e4567-e89b-42d3-a456-426614174003',
  disabledAt: null,
  createdAt: date,
  roles: [{ id: '123e4567-e89b-42d3-a456-426614174004', name: 'Dispatcher', slug: 'dispatcher', isSystem: false }],
  activeSessionCount: 1,
  activeSessions: [{ id: sessionId, createdAt: date, lastSeenAt: date, expiresAt: date, createdIp: '192.0.2.4', userAgent: 'Test browser' }],
};
const inactive = { ...account, status: 'disabled', disabledAt: date, activeSessions: [], activeSessionCount: 0 } satisfies StaffAccountDetail;
const noSessions = { ...account, activeSessions: [], activeSessionCount: 0 } satisfies StaffAccountDetail;
const otherSession = { ...account.activeSessions[0], id: '123e4567-e89b-42d3-a456-426614174005', createdIp: '192.0.2.5' };
const detailPath = `/staff/${account.id}`;
const detailApi = '/admin' + detailPath;
const canManage: AdminPermission[] = ['staff.view', 'staff.manage'];
const fetchMock = vi.fn<typeof fetch>();
const emptySearchKey = [...staffListKey, ''] as const;

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected API request'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderAt(path: string, permissions: AdminPermission[]) {
  const client = new QueryClient();
  client.setQueryData(meKey, {
    staff: { id: actorId, permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false },
    csrfToken: csrf,
  });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return client;
}

function expectRequest(index: number, path: string, method: 'GET' | 'POST' | 'DELETE', body?: object) {
  const [url, init] = fetchMock.mock.calls[index - 1] ?? [];
  const headers = new Headers(init?.headers);
  expect(url).toBe(path);
  expect(init?.method).toBe(method);
  expect(init?.credentials).toBe('same-origin');
  expect(init?.body).toBe(body ? JSON.stringify(body) : undefined);
  expect(headers.get('Content-Type')).toBe(body ? 'application/json' : null);
  expect(headers.get('X-CSRF-Token')).toBe(method === 'GET' ? null : csrf);
  const key = headers.get(IDEMPOTENCY_KEY_HEADER);
  if (method === 'GET') expect(key).toBeNull();
  else expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  return key;
}

function cacheStaffList(client: QueryClient) {
  client.setQueryData(emptySearchKey, { pages: [{ items: [account], nextCursor: null }], pageParams: [null] });
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fillReason(reason: string) {
  const input = await screen.findByRole('textbox', { name: 'Reason' });
  fireEvent.change(input, { target: { value: reason } });
  return input;
}

test.each(['/staff', detailPath])('denies %s and hides the Staff link without staff.view', (path) => {
  renderAt(path, ['staff.manage']);

  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: 'Staff' })).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('lists staff, submits encoded search, appends the next page and omits empty search', async () => {
  const next = { ...account, id: actorId, displayName: 'Sokha Chan' };
  fetchMock
    .mockResolvedValueOnce(Response.json({ items: [account], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [account], nextCursor: 'opaque_-next' }))
    .mockResolvedValueOnce(Response.json({ items: [next], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [account], nextCursor: null }));
  renderAt('/staff', ['staff.view']);

  const link = await screen.findByRole('link', { name: account.displayName });
  expect(link.getAttribute('href')).toBe(detailPath);
  expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Staff' }).getAttribute('href')).toBe('/staff');
  expect(document.title).toBe(strings.app.title('Staff accounts'));
  const row = link.closest('tr')!;
  const cells = within(row);
  expect(cells.getByText(account.email)).toBeDefined();
  expect(cells.getByText('Active')).toBeDefined();
  expect(cells.getByText('Dispatcher')).toBeDefined();
  expect(cells.getByText('1')).toBeDefined();
  expectRequest(1, '/admin/staff', 'GET');
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

  const search = screen.getByRole('searchbox', { name: 'Search staff' });
  fireEvent.change(search, { target: { value: 'Dara & Sok +' } });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));

  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
  await screen.findByRole('link', { name: next.displayName });
  expect(screen.getByRole('link', { name: account.displayName })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  expectRequest(2, '/admin/staff?search=Dara+%26+Sok+%2B', 'GET');
  expectRequest(3, '/admin/staff?search=Dara+%26+Sok+%2B&cursor=opaque_-next', 'GET');

  fireEvent.change(search, { target: { value: '  ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expectRequest(4, '/admin/staff', 'GET');
});

test('shows a generic alert for an invalid staff list response and retries the search', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ items: [account], nextCursor: 123 }))
    .mockResolvedValueOnce(Response.json({ items: [account], nextCursor: null }));
  renderAt('/staff', ['staff.view']);

  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));

  await screen.findByRole('link', { name: account.displayName });
  expectRequest(2, '/admin/staff', 'GET');
});

test.each([
  { name: 'without staff.manage', id: account.id, permissions: ['staff.view'] satisfies AdminPermission[] },
  { name: 'on the signed-in account', id: actorId, permissions: canManage },
])('shows staff details and sessions but hides write controls $name', async ({ id, permissions }) => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...account, id }));
  renderAt(`/staff/${id}`, permissions);

  await screen.findByRole('heading', { name: account.displayName });
  expect(document.title).toBe(strings.app.title(account.displayName));
  expect(screen.getByText('Dispatcher')).toBeDefined();
  expect(screen.getByText('Super admin')).toBeDefined();
  expect(screen.getByText('Yes')).toBeDefined();
  expect(screen.getByText(account.linkedUserId!)).toBeDefined();
  const sessions = within(screen.getByRole('table', { name: 'Active sessions' }));
  expect(sessions.getByText('192.0.2.4')).toBeDefined();
  expect(sessions.getByText('Test browser')).toBeDefined();
  expect(sessions.getAllByText(new Date(date).toLocaleString())).toHaveLength(3);
  expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull();
  expect(screen.queryByRole('button', { name: /disable|enable|kill session|revoke all/i })).toBeNull();
  expectRequest(1, `/admin/staff/${id}`, 'GET');
});

test('shows a not-found alert for an unknown staff account', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
  renderAt(detailPath, ['staff.view']);

  expect((await screen.findByRole('alert')).textContent).toBe('Staff account or session not found.');
});

test.each(['/staff/%2E%2E', '/staff/not-a-uuid'])('rejects malformed staff route %s before making a request', (path) => {
  renderAt(path, ['staff.view']);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: strings.notFound.title })).toBeDefined();
});

test('isolates user-agent text containing bidi controls', async () => {
  const userAgent = 'Browser \u202e123';
  const session = { ...account.activeSessions[0], userAgent };
  fetchMock.mockResolvedValueOnce(Response.json({ ...account, activeSessions: [session] }));
  renderAt(detailPath, ['staff.view']);

  const sessions = within(await screen.findByRole('table', { name: 'Active sessions' }));
  expect(sessions.getByText(userAgent, { selector: 'bdi' }).closest('td')).not.toBeNull();
});

test('redirects to sign in when the staff endpoint returns 401', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
  renderAt(detailPath, ['staff.view']);

  await screen.findByRole('heading', { name: 'Sign in' });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('validates empty and blank reasons before disabling staff and refreshes the list cache', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ items: [account], nextCursor: null }))
    .mockResolvedValueOnce(Response.json(account))
    .mockResolvedValueOnce(Response.json(inactive));
  const client = renderAt('/staff', canManage);
  fireEvent.click(await screen.findByRole('link', { name: account.displayName }));

  await fillReason('');
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('');
  const disable = screen.getByRole('button', { name: `Disable account for ${account.displayName}` });
  fireEvent.click(disable);
  expect(screen.getByRole('alert').textContent).toBe('Enter a reason of up to 1,000 characters.');
  await fillReason('   ');
  fireEvent.click(disable);
  expect(screen.getByRole('alert').textContent).toBe('Enter a reason of up to 1,000 characters.');
  expect(fetchMock).toHaveBeenCalledTimes(2);

  await fillReason('  Left the team  ');
  fireEvent.click(disable);

  expect(await screen.findByText('Account disabled.')).toBe(status);
  expect(screen.getByText('Disabled')).toBeDefined();
  expect(screen.queryByRole('alert')).toBeNull();
  expectRequest(3, `${detailApi}/disable`, 'POST', { reason: 'Left the team' });
  expect(client.getQueryState(emptySearchKey)?.isInvalidated).toBe(true);
});

test.each([
  [409, 'The account or session changed, or this action would disable the last active super admin.'],
  [403, 'You do not have permission to perform this action, including on your own account.'],
])('shows the HTTP %i alert for a disable request and refreshes staff', async (status, message) => {
  const refreshed = status === 409 ? inactive : account;
  fetchMock.mockResolvedValueOnce(Response.json(account))
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(Response.json(refreshed));
  const client = renderAt(detailPath, canManage);
  cacheStaffList(client);

  await fillReason('Left the team');
  fireEvent.click(screen.getByRole('button', { name: `Disable account for ${account.displayName}` }));

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expectRequest(3, detailApi, 'GET');
  expect(screen.getByText(status === 409 ? 'Disabled' : 'Active')).toBeDefined();
  if (status === 409) {
    expect(screen.queryByRole('button', { name: /disable account/i })).toBeNull();
    expect(screen.getByRole('button', { name: /enable account/i })).toBeDefined();
  }
  expect(client.getQueryState(emptySearchKey)?.isInvalidated).toBe(true);
});

test('synchronous disable submissions send a single write', async () => {
  const response = deferredResponse();
  fetchMock.mockResolvedValueOnce(Response.json(account)).mockReturnValue(response.promise);
  renderAt(detailPath, canManage);

  await fillReason('Left the team');
  const form = screen.getByRole('button', { name: /disable account/i }).closest('form')!;
  await act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
    return Promise.resolve();
  });

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expectRequest(2, `${detailApi}/disable`, 'POST', { reason: 'Left the team' });
  response.resolve(Response.json(inactive));
  await screen.findByText('Disabled');
});

test('synchronous Enable clicks send a single write', async () => {
  const response = deferredResponse();
  fetchMock.mockResolvedValueOnce(Response.json(inactive)).mockReturnValue(response.promise);
  renderAt(detailPath, canManage);

  const enable = await screen.findByRole('button', { name: `Enable account for ${account.displayName}` });
  await act(() => {
    fireEvent.click(enable);
    fireEvent.click(enable);
    return Promise.resolve();
  });

  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  expectRequest(2, `${detailApi}/enable`, 'POST', {});
  response.resolve(Response.json(account));
  await screen.findByText('Active');
});

test('enables staff and uses distinct idempotency keys for two user actions', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(inactive)).mockResolvedValueOnce(Response.json(account))
    .mockResolvedValueOnce(Response.json(inactive));
  renderAt(detailPath, canManage);

  fireEvent.click(await screen.findByRole('button', { name: `Enable account for ${account.displayName}` }));
  expect(await screen.findByText('Account enabled.')).toBe(screen.getByRole('status'));
  expect(screen.getByText('Active')).toBeDefined();

  await fillReason('Left the team');
  fireEvent.click(screen.getByRole('button', { name: `Disable account for ${account.displayName}` }));
  await screen.findByText('Disabled');

  const enableKey = expectRequest(2, `${detailApi}/enable`, 'POST', {});
  const disableKey = expectRequest(3, `${detailApi}/disable`, 'POST', { reason: 'Left the team' });
  expect(enableKey).not.toBe(disableKey);
});

test('blocks staff writes when the CSRF token is missing', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(inactive)).mockResolvedValueOnce(Response.json(inactive));
  const client = renderAt(detailPath, canManage);
  const enable = await screen.findByRole('button', { name: `Enable account for ${account.displayName}` });
  client.setQueryData(meKey, { staff: { id: actorId, permissions: canManage } });

  fireEvent.click(enable);

  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expectRequest(2, detailApi, 'GET');
});

test('only kills a session after confirmation, accepts 204 and reloads sessions', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  fetchMock.mockResolvedValueOnce(Response.json(account))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json(noSessions));
  const client = renderAt(detailPath, canManage);
  cacheStaffList(client);

  const kill = await screen.findByRole('button', { name: /kill session.*192\.0\.2\.4/i });
  fireEvent.click(kill);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fireEvent.click(kill);

  expect(await screen.findByText('Session ended.')).toBe(screen.getByRole('status'));
  expect(screen.queryByText('192.0.2.4')).toBeNull();
  expectRequest(2, `${detailApi}/sessions/${sessionId}`, 'DELETE');
  expectRequest(3, detailApi, 'GET');
  expect(client.getQueryState(emptySearchKey)?.isInvalidated).toBe(true);
});

test('refreshes staff after a kill returns HTTP 404 and removes the expired session', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fetchMock.mockResolvedValueOnce(Response.json(account))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json(noSessions));
  const client = renderAt(detailPath, canManage);
  cacheStaffList(client);

  fireEvent.click(await screen.findByRole('button', { name: /kill session/i }));

  expect((await screen.findByRole('alert')).textContent).toBe('Staff account or session not found.');
  expectRequest(3, detailApi, 'GET');
  expect(screen.queryByText('192.0.2.4')).toBeNull();
  expect(client.getQueryState(emptySearchKey)?.isInvalidated).toBe(true);
});

test('uses distinct idempotency keys for consecutive session kills', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fetchMock.mockResolvedValueOnce(Response.json({ ...account, activeSessions: [...account.activeSessions, otherSession], activeSessionCount: 2 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ ...account, activeSessions: [otherSession], activeSessionCount: 1 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json(noSessions));
  renderAt(detailPath, canManage);

  fireEvent.click(await screen.findByRole('button', { name: /kill session.*192\.0\.2\.4/i }));
  await screen.findByText('Session ended.');
  fireEvent.click(screen.getByRole('button', { name: /kill session.*192\.0\.2\.5/i }));

  await screen.findByText('No active sessions.');
  const firstKey = expectRequest(2, `${detailApi}/sessions/${sessionId}`, 'DELETE');
  const secondKey = expectRequest(4, `${detailApi}/sessions/${otherSession.id}`, 'DELETE');
  expect(firstKey).not.toBe(secondKey);
});

test('only revokes all sessions after confirmation and shows the returned count', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  fetchMock.mockResolvedValueOnce(Response.json(account))
    .mockResolvedValueOnce(Response.json({ revokedCount: 2 }))
    .mockResolvedValueOnce(Response.json(noSessions));
  const client = renderAt(detailPath, canManage);
  cacheStaffList(client);

  const revoke = await screen.findByRole('button', { name: `Revoke all sessions for ${account.displayName}` });
  fireEvent.click(revoke);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fireEvent.click(revoke);

  expect(await screen.findByText('2 sessions revoked.')).toBe(screen.getByRole('status'));
  expect(screen.queryByText('192.0.2.4')).toBeNull();
  expectRequest(2, `${detailApi}/sessions/revoke-all`, 'POST', {});
  expectRequest(3, detailApi, 'GET');
  expect(client.getQueryState(emptySearchKey)?.isInvalidated).toBe(true);
});

test.each(['success', 'error'])('ignores a write that settles with %s after a staff switch', async (outcome) => {
  const response = deferredResponse();
  fetchMock.mockResolvedValueOnce(Response.json(inactive)).mockReturnValueOnce(response.promise);
  const client = renderAt(detailPath, canManage);
  cacheStaffList(client);
  const queryKey = staffDetailKey(account.id);

  fireEvent.click(await screen.findByRole('button', { name: /enable account/i }));
  await waitFor(() => expectRequest(2, `${detailApi}/enable`, 'POST', {}));
  await act(() => setSession(client, {
    staff: {
      id: '123e4567-e89b-42d3-a456-426614174006',
      permissions: [],
      displayName: 'Other staff',
      email: 'other@lern.example',
      isSuperAdmin: false,
    },
    csrfToken: 'new-staff-csrf-token',
  }));
  expect(client.getQueryData(queryKey)).toBeUndefined();
  cacheStaffList(client);

  response.resolve(outcome === 'success' ? Response.json(account) : new Response(null, { status: 409 }));
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe(outcome));

  expect(client.getQueryData(queryKey)).toBeUndefined();
  expect(client.getQueryState(emptySearchKey)?.isInvalidated).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
