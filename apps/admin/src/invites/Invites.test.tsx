import { IDEMPOTENCY_KEY_HEADER, type AdminPermission, type StaffInviteItem, type StaffRoleListResponse } from '@lern/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey, setSession } from '../auth/api';
import { rolesListKey } from '../roles/api';

const path = '/admin/invites';
const actorId = '123e4567-e89b-42d3-a456-426614174000';
const csrf = 'staff-csrf-token';
const date = '2026-12-09T08:00:00.000Z';
const dispatcher = { id: '123e4567-e89b-42d3-a456-426614174004', name: 'Dispatcher', slug: 'dispatcher', isSystem: false };
const systemRole = { id: '123e4567-e89b-42d3-a456-426614174005', name: 'System role', slug: 'system', isSystem: true };
const superAdmin = { id: '123e4567-e89b-42d3-a456-426614174006', name: 'Super admin', slug: 'super_admin', isSystem: false };
const roles = {
  items: [dispatcher, systemRole, superAdmin].map((role) => ({
    ...role, description: '', permissions: [], assignableByRoleIds: [systemRole.id],
    assignedStaffCount: 0, createdAt: date, updatedAt: date,
  })),
} satisfies StaffRoleListResponse;
const open: StaffInviteItem = {
  id: '123e4567-e89b-42d3-a456-426614174001', email: 'dara@lern.example', displayName: 'Dara Sok',
  roleId: dispatcher.id, invitedBy: actorId, status: 'open', createdAt: date,
  expiresAt: '2026-12-12T08:00:00.000Z', acceptedAt: null, revokedAt: null,
};
const accepted = {
  ...open, email: 'sokha@lern.example', id: '123e4567-e89b-42d3-a456-426614174002', status: 'accepted', acceptedAt: date,
} satisfies StaffInviteItem;
const expired = {
  ...open, email: 'bopha@lern.example', id: '123e4567-e89b-42d3-a456-426614174003', status: 'expired',
} satisfies StaffInviteItem;
const revoked = {
  ...open, email: 'chan@lern.example', id: '123e4567-e89b-42d3-a456-426614174007', status: 'revoked', revokedAt: date,
} satisfies StaffInviteItem;
const listFetch = vi.fn<typeof fetch>();
const rolesFetch = vi.fn<typeof fetch>();
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected API request'));
  listFetch.mockReset().mockImplementation(() => Promise.resolve(Response.json({ items: [], nextCursor: null })));
  rolesFetch.mockReset().mockImplementation(() => Promise.resolve(Response.json(roles)));
  vi.stubGlobal('fetch', ((url, init) => {
    if (init?.method === 'GET' && typeof url === 'string') {
      if (url === '/admin/roles') return rolesFetch(url, init);
      if (url.split('?')[0] === path) return listFetch(url, init);
    }
    return fetchMock(url, init);
  }) satisfies typeof fetch);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderAt(permissions: AdminPermission[], initialPath = '/invites') {
  const client = new QueryClient();
  client.setQueryData(meKey, {
    staff: { id: actorId, permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false },
    csrfToken: csrf,
  });
  const router = createMemoryRouter(routes, { initialEntries: [initialPath] });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return client;
}

test.each(['staff.view', 'staff.invite'] as const)('shows the Invites nav link and route with only %s', async (permission) => {
  renderAt([permission], '/');

  const link = within(screen.getByRole('navigation')).getByRole('link', { name: 'Invites' });
  expect(link.getAttribute('href')).toBe('/invites');
  fireEvent.click(link);

  expect(screen.getByRole('heading', { level: 1, name: 'Invites' })).toBeDefined();
  expect(link.getAttribute('aria-current')).toBe('page');
  await screen.findByText('No invites found.');
});

test('denies the route and hides the nav link without either invite permission', () => {
  renderAt(['staff.manage']);

  expect(screen.getByRole('heading', { name: 'Access denied' })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: 'Invites' })).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(listFetch).not.toHaveBeenCalled();
  expect(rolesFetch).not.toHaveBeenCalled();
});

test('lists invites and role names with view-only access and loads the next cursor', async () => {
  const cursor = 'opaque_-next';
  const missingRole = { ...revoked, roleId: actorId };
  listFetch
    .mockResolvedValueOnce(Response.json({ items: [open, accepted, expired], nextCursor: cursor }))
    .mockResolvedValueOnce(Response.json({ items: [missingRole], nextCursor: null }));
  renderAt(['staff.view']);

  const table = await screen.findByRole('table', { name: 'Invites' });
  const region = screen.getByRole('region', { name: 'Invites' });
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent))
    .toEqual(['Email', 'Display name', 'Role', 'Status', 'Expires', 'Created']);
  const row = within((await screen.findByText(open.email)).closest('tr')!);
  expect(row.getByText(open.displayName)).toBeDefined();
  expect(await row.findByText(dispatcher.name)).toBeDefined();
  expect(row.getByText('Open')).toBeDefined();
  expect(row.getAllByRole('time').map((time) => time.getAttribute('datetime'))).toEqual([open.expiresAt, open.createdAt]);
  expect(screen.getByText('Accepted')).toBeDefined();
  expect(screen.getByText('Expired')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Create invite' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Revoke invite/ })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

  expect(await screen.findByText('Revoked')).toBeDefined();
  expect(screen.getByText(missingRole.roleId)).toBeDefined();
  expect(screen.getByText(open.email)).toBeDefined();
  expect(listFetch.mock.calls.map(([url]) => url)).toEqual([path, path + '?cursor=' + cursor]);
});

test.each([
  [400, 'Check the invite details and try again.'],
  [403, 'You do not have permission to perform this action.'],
  [404, 'Invite not found.'],
  [500, 'Something went wrong. Try again.'],
])('shows an alert for a list failure with HTTP %s', async (status, message) => {
  listFetch.mockResolvedValueOnce(new Response(null, { status }));
  renderAt(['staff.view']);

  expect((await screen.findByRole('alert')).textContent).toBe(message);
});

const token = 'raw-test-invite-token';

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fillCreate(ttlHours?: number) {
  const picker = screen.getByRole('combobox', { name: 'Role' });
  await within(picker).findByRole('option', { name: dispatcher.name });
  fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: open.email } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Display name' }), { target: { value: open.displayName } });
  fireEvent.change(picker, { target: { value: dispatcher.id } });
  if (ttlHours !== undefined) {
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Expires in hours' }), { target: { value: ttlHours } });
  }
  return screen.getByRole<HTMLButtonElement>('button', { name: 'Create invite' });
}

function expectWrite(url: string, body: object) {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [requestedUrl, init] = fetchMock.mock.calls[0];
  const headers = new Headers(init?.headers);
  expect(requestedUrl).toBe(url);
  expect(init?.method).toBe('POST');
  expect(init?.credentials).toBe('same-origin');
  expect(init?.body).toBe(JSON.stringify(body));
  expect(headers.get('Content-Type')).toBe('application/json');
  expect(headers.get('X-CSRF-Token')).toBe(csrf);
  return headers.get(IDEMPOTENCY_KEY_HEADER);
}

test('creates once with CSRF and no idempotency key, refreshes the list, and exposes the link only on the page', async () => {
  const response = deferredResponse();
  fetchMock.mockReturnValue(response.promise);
  listFetch
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [open], nextCursor: null }));
  const client = renderAt(['staff.invite']);

  const create = await fillCreate(24);
  expect(screen.queryByRole('option', { name: systemRole.name })).toBeNull();
  expect(screen.queryByRole('option', { name: superAdmin.name })).toBeNull();

  await act(() => {
    fireEvent.click(create);
    fireEvent.click(create);
    return Promise.resolve();
  });

  expect(expectWrite(path, { email: open.email, displayName: open.displayName, roleId: dispatcher.id, ttlHours: 24 })).toBeNull();
  response.resolve(Response.json({ ...open, token }, { status: 201 }));

  const link = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Invite link' });
  const expectedLink = window.location.origin + '/invite#' + token;
  expect(link.readOnly).toBe(true);
  expect(link.value).toBe(expectedLink);
  expect(screen.getAllByRole('status').some((status) => status.textContent?.includes('will not be shown again'))).toBe(true);
  expect(await screen.findByText(open.email)).toBeDefined();
  expect(listFetch).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(client.getQueryCache().getAll().map(({ state }) => state))).not.toContain(token);
  expect(JSON.stringify(client.getMutationCache().getAll().map(({ state }) => state))).not.toContain(token);

  const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error());
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  expect(writeText).toHaveBeenCalledWith(expectedLink);
  await screen.findByText('Link copied.');
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Could not copy the link. Copy it from the field.');

  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('textbox', { name: 'Invite link' })).toBeNull();
});

test('disables create until the role catalog loads', async () => {
  const response = deferredResponse();
  rolesFetch.mockReturnValue(response.promise);
  renderAt(['staff.invite']);

  const create = screen.getByRole<HTMLButtonElement>('button', { name: 'Create invite' });
  expect(create.disabled).toBe(true);
  fireEvent.submit(create.form!);
  expect(fetchMock).not.toHaveBeenCalled();

  response.resolve(Response.json(roles));
  await screen.findByRole('option', { name: dispatcher.name });
  expect(create.disabled).toBe(false);
});

test.each([
  [403, "You can't invite into that role."],
  [409, 'An open invite for this email exists, or this email already belongs to a staff member'],
])('shows the create error for HTTP %s and refreshes the list', async (status, message) => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status }));
  listFetch
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [open], nextCursor: null }));
  renderAt(['staff.invite']);

  fireEvent.click(await fillCreate());

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(await screen.findByText(open.email)).toBeDefined();
  expect(listFetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('textbox', { name: 'Invite link' })).toBeNull();
  expect(expectWrite(path, { email: open.email, displayName: open.displayName, roleId: dispatcher.id, ttlHours: 72 })).toBeNull();
});

test('clears the one-time link on navigation away', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...open, token }, { status: 201 }));
  renderAt(['staff.invite']);

  fireEvent.click(await fillCreate());
  await screen.findByRole('textbox', { name: 'Invite link' });

  fireEvent.click(screen.getByRole('link', { name: 'Home' }));
  fireEvent.click(screen.getByRole('link', { name: 'Invites' }));
  expect(screen.getByRole('heading', { name: 'Invites' })).toBeDefined();
  expect(screen.queryByRole('textbox', { name: 'Invite link' })).toBeNull();
});

test('validates the expiry without sending a create request', async () => {
  renderAt(['staff.invite']);
  const create = await fillCreate(169);

  fireEvent.submit(create.form!);

  expect((await screen.findByRole('alert')).textContent).toBe('Check the invite details and try again.');
  expect(fetchMock).not.toHaveBeenCalled();
  await waitFor(() => expect(listFetch).toHaveBeenCalledTimes(1));
});

test('revoke is available only for open or expired invites and sends one authenticated write', async () => {
  const response = deferredResponse();
  fetchMock.mockReturnValue(response.promise);
  const refreshed = { ...open, status: 'revoked', revokedAt: date };
  listFetch
    .mockResolvedValueOnce(Response.json({ items: [open, expired, accepted, revoked], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [refreshed], nextCursor: null }));
  const uuid = vi.spyOn(crypto, 'randomUUID');
  renderAt(['staff.invite']);

  const button = await screen.findByRole('button', { name: 'Revoke invite for ' + open.email });
  expect(screen.getByRole('button', { name: 'Revoke invite for ' + expired.email })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Revoke invite for ' + accepted.email })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Revoke invite for ' + revoked.email })).toBeNull();
  const row = within(button.closest('tr')!);
  fireEvent.change(row.getByRole('textbox', { name: `Reason (optional) for revoking ${open.email}` }), { target: { value: '  No longer needed  ' } });

  const callsBefore = uuid.mock.calls.length;
  await act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
    return Promise.resolve();
  });

  expect(expectWrite(path + '/' + open.id + '/revoke', { reason: 'No longer needed' }))
    .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  expect(uuid.mock.calls.length - callsBefore).toBe(1);
  response.resolve(Response.json(refreshed));

  await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke invite for ' + open.email })).toBeNull());
  expect(screen.getByText('Revoked')).toBeDefined();
  expect(listFetch).toHaveBeenCalledTimes(2);
});

test('omits a blank revoke reason, reports HTTP 409 and refreshes the invite status', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 409 }));
  listFetch
    .mockResolvedValueOnce(Response.json({ items: [expired], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [{ ...expired, status: 'accepted', acceptedAt: date }], nextCursor: null }));
  renderAt(['staff.invite']);

  fireEvent.click(await screen.findByRole('button', { name: 'Revoke invite for ' + expired.email }));

  expect((await screen.findByRole('alert')).textContent).toBe('This invite was already accepted or revoked.');
  expect(await screen.findByText('Accepted')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Revoke invite for ' + expired.email })).toBeNull();
  expect(listFetch).toHaveBeenCalledTimes(2);
  expect(expectWrite(path + '/' + expired.id + '/revoke', {})).toBeTruthy();
});

test('refreshes after create even while the initial list request is pending', async () => {
  const initialList = deferredResponse();
  listFetch.mockReturnValueOnce(initialList.promise)
    .mockResolvedValueOnce(Response.json({ items: [open], nextCursor: null }));
  fetchMock.mockResolvedValueOnce(Response.json({ ...open, token }, { status: 201 }));
  renderAt(['staff.invite']);

  fireEvent.click(await fillCreate());
  await screen.findByRole('textbox', { name: 'Invite link' });
  expect(await screen.findByText(open.email)).toBeDefined();
  expect(listFetch).toHaveBeenCalledTimes(2);

  await act(async () => {
    initialList.resolve(Response.json({ items: [], nextCursor: null }));
    await initialList.promise;
  });
  expect(screen.getByText(open.email)).toBeDefined();
});

test('announces a successful revoke and focuses the page heading after the row action disappears', async () => {
  const refreshed = { ...open, status: 'revoked', revokedAt: date };
  listFetch
    .mockResolvedValueOnce(Response.json({ items: [open], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [refreshed], nextCursor: null }));
  fetchMock.mockResolvedValueOnce(Response.json(refreshed));
  renderAt(['staff.invite']);

  const button = await screen.findByRole('button', { name: 'Revoke invite for ' + open.email });
  button.focus();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);

  await screen.findByText('Revoked');
  const status = await screen.findByText(`Invite for ${open.email} revoked.`);
  expect(status.getAttribute('role')).toBe('status');
  const heading = screen.getByRole('heading', { level: 1, name: 'Invites' });
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(heading);
});

test('labels each revoke reason with its invite email', async () => {
  listFetch.mockResolvedValueOnce(Response.json({ items: [open, expired], nextCursor: null }));
  renderAt(['staff.invite']);

  await screen.findByText(open.email);
  for (const item of [open, expired]) {
    const input = screen.getByLabelText(`Reason (optional) for revoking ${item.email}`);
    expect(within(input.closest('tr')!).getByText(item.email)).toBeDefined();
  }
});

test('keeps create available after a background refresh of cached roles fails', async () => {
  const client = renderAt(['staff.invite']);
  const create = await fillCreate();
  rolesFetch.mockResolvedValueOnce(new Response(null, { status: 500 }));

  await act(() => client.refetchQueries({ queryKey: rolesListKey }));

  expect((await screen.findByRole('alert')).textContent).toBe('Could not load roles.');
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Role' }).disabled).toBe(false);
  expect(create.disabled).toBe(false);
});

test('clears a shown one-time link when a different staff member takes over the session', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...open, token }, { status: 201 }));
  const client = renderAt(['staff.invite']);

  fireEvent.click(await fillCreate());
  await screen.findByRole('textbox', { name: 'Invite link' });

  await act(() => setSession(client, {
    staff: {
      id: accepted.id, permissions: ['staff.invite', 'staff.view'], displayName: 'Other staff',
      email: 'other@lern.example', isSuperAdmin: false,
    },
    csrfToken: 'other-staff-csrf',
  }));

  await screen.findByRole('link', { name: 'Staff' });
  expect(screen.queryByRole('textbox', { name: 'Invite link' })).toBeNull();
});

test('keeps loaded rows and retries the same cursor after Load more fails', async () => {
  const cursor = 'opaque_-next';
  listFetch
    .mockResolvedValueOnce(Response.json({ items: [open], nextCursor: cursor }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ items: [accepted], nextCursor: null }));
  renderAt(['staff.view']);

  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));

  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
  expect(screen.getByText(open.email)).toBeDefined();
  expect(listFetch).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

  expect(await screen.findByText(accepted.email)).toBeDefined();
  expect(screen.getByText(open.email)).toBeDefined();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(listFetch.mock.calls.map(([url]) => url)).toEqual([path, path + '?cursor=' + cursor, path + '?cursor=' + cursor]);
});
