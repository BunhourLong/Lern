import { ADMIN_PERMISSIONS, IDEMPOTENCY_KEY_HEADER, type AdminPermission, type StaffAccountDetail, type StaffRoleDetail } from '@lern/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey } from '../auth/api';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const csrf = 'staff-csrf-token';
const date = '2026-12-09T08:00:00.000Z';
const support: StaffRoleDetail = {
  id: '123e4567-e89b-42d3-a456-426614174004', slug: 'support', name: 'Support', description: 'Helps riders.',
  permissions: ['users.view', 'drivers.view'], isSystem: false, assignableByRoleIds: [],
  assignedStaffCount: 3, createdAt: date, updatedAt: date,
};
const system: StaffRoleDetail = {
  ...support, id: '123e4567-e89b-42d3-a456-426614174005', slug: 'system', name: 'System role', isSystem: true,
};
const superAdmin: StaffRoleDetail = {
  ...support, id: '123e4567-e89b-42d3-a456-426614174006', slug: 'super_admin', name: 'Super admin', isSystem: false,
};
const list = { items: [support, system, superAdmin] };
const path = '/roles';
const api = '/admin/roles';
const detailPath = (role: StaffRoleDetail) => `${path}/${role.id}`;
const detailApi = (role: StaffRoleDetail) => '/admin' + detailPath(role);
const listFetch = vi.fn<typeof fetch>();
const detailFetch = vi.fn<typeof fetch>();
const writeFetch = vi.fn<typeof fetch>();

beforeEach(() => {
  listFetch.mockReset().mockImplementation(() => Promise.resolve(Response.json(list)));
  detailFetch.mockReset().mockImplementation((url) => {
    const role = list.items.find((role) => detailApi(role) === url);
    return Promise.resolve(role ? Response.json(role) : new Response(null, { status: 404 }));
  });
  writeFetch.mockReset().mockRejectedValue(new Error('Unexpected role write'));
  vi.stubGlobal('fetch', ((url, init) => {
    if (url === api && init?.method === 'GET') return listFetch(url, init);
    if (typeof url === 'string' && url.startsWith(api + '/') && init?.method === 'GET') return detailFetch(url, init);
    return writeFetch(url, init);
  }) satisfies typeof fetch);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderAt(
  initialEntry: string | { pathname: string; state: { roleDeleted: boolean } },
  permissions: AdminPermission[],
  isSuperAdmin = false,
  client = new QueryClient(),
) {
  client.setQueryData(meKey, {
    staff: { id: actorId, permissions, isSuperAdmin, displayName: 'Staff', email: 'staff@lern.example' },
    csrfToken: csrf,
  });
  const router = createMemoryRouter(routes, { initialEntries: [initialEntry] });
  const view = render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return { client, router, view };
}

test.each(['staff.view', 'staff.invite', 'roles.manage'] as const)('shows the Roles nav link and route with only %s', async (permission) => {
  renderAt('/', [permission]);

  const link = within(screen.getByRole('navigation')).getByRole('link', { name: 'Roles' });
  expect(link.getAttribute('href')).toBe(path);
  fireEvent.click(link);
  expect(screen.getByRole('heading', { name: 'Roles', level: 1 })).toBeDefined();
  expect(link.getAttribute('aria-current')).toBe('page');
  expect(await screen.findByRole('link', { name: 'Support' })).toBeDefined();
});

test.each([path, detailPath(support)])('denies %s and hides the Roles link without a read permission', (route) => {
  renderAt(route, []);

  expect(screen.getByRole('heading', { name: 'Access denied' })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: 'Roles' })).toBeNull();
  expect(listFetch).not.toHaveBeenCalled();
  expect(detailFetch).not.toHaveBeenCalled();
});

test('lists role links, slugs, system markers and counts with table headers', async () => {
  renderAt(path, ['staff.view']);

  const link = await screen.findByRole('link', { name: 'Support' });
  expect(link.getAttribute('href')).toBe(detailPath(support));
  const table = within(screen.getByRole('table', { name: 'Roles' }));
  expect(table.getAllByRole('columnheader').map((header) => header.textContent)).toEqual(
    ['Name', 'Slug', 'Type', 'Permissions', 'Assigned staff'],
  );
  const row = within(link.closest('tr')!);
  expect(row.getByText(support.slug)).toBeDefined();
  expect(row.getByText('2')).toBeDefined();
  expect(row.getByText('3')).toBeDefined();
  expect(table.getAllByText('System')).toHaveLength(2);
  expect(screen.getByRole('status').textContent).toBe('');
  expect(screen.queryByRole('button', { name: /Create role/ })).toBeNull();
  expect(listFetch).toHaveBeenCalledTimes(1);
});

test('mounts the delete status region before inserting the confirmation', async () => {
  renderAt({ pathname: path, state: { roleDeleted: true } }, ['staff.view']);
  const status = screen.getByRole('status');
  expect(status.textContent).not.toBe('Role deleted.');

  expect(await screen.findByText('Role deleted.')).toBe(status);
  expect(screen.getAllByRole('status')).toEqual([status]);
});

test('shows not found for a malformed role UUID without fetching it', () => {
  renderAt('/roles/x', ['roles.manage']);

  expect(screen.getByRole('heading', { name: 'Page not found' })).toBeDefined();
  expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Roles' }).getAttribute('aria-current')).toBe('page');
  expect(listFetch).not.toHaveBeenCalled();
  expect(detailFetch).not.toHaveBeenCalled();
});

test('shows an alert for a valid UUID that the API cannot find', async () => {
  renderAt('/roles/123e4567-e89b-42d3-a456-426614174009', ['staff.invite']);

  expect((await screen.findByRole('alert')).textContent).toBe('Role not found.');
  expect(detailFetch).toHaveBeenCalledTimes(1);
});

test('staff.view can view details and permissions without write controls', async () => {
  renderAt(detailPath(support), ['staff.view']);

  expect(await screen.findByRole('heading', { name: support.name, level: 1 })).toBeDefined();
  expect(screen.getByText(support.slug)).toBeDefined();
  expect(screen.getByText(support.description)).toBeDefined();
  expect(screen.getByText('drivers.view')).toBeDefined();
  expect(screen.queryByRole('button', { name: /Save role|Delete role/ })).toBeNull();
});

test.each([system, superAdmin])('shows $slug as read-only even to a super admin', async (role) => {
  renderAt(detailPath(role), ['roles.manage'], true);

  expect(await screen.findByRole('heading', { name: role.name, level: 1 })).toBeDefined();
  expect(screen.getByText("System roles can't be changed.")).toBeDefined();
  expect(screen.queryByRole('button', { name: /Save role|Delete role/ })).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull();
});

const canManage: AdminPermission[] = ['roles.manage', 'drivers.view', 'users.view'];
const created: StaffRoleDetail = {
  ...support, id: '123e4567-e89b-42d3-a456-426614174008', name: 'Dispatch', slug: 'dispatch',
  description: '', permissions: ['drivers.view'], assignedStaffCount: 0,
};

function fill(label: string, value: string, scope: Pick<typeof screen, 'getByRole'> = screen) {
  fireEvent.change(scope.getByRole('textbox', { name: label }), { target: { value } });
}

function fillCreate() {
  fill('Name', created.name);
  fill('Slug', created.slug);
  fill('Reason', '  Add a dispatch role  ');
  fireEvent.click(screen.getByRole('checkbox', { name: 'drivers.view' }));
  return screen.getByRole('button', { name: 'Create role Dispatch' });
}

function expectWrite(method: string, url: string, body: object, index = 0) {
  const [actualUrl, init] = writeFetch.mock.calls[index] ?? [];
  expect(actualUrl).toBe(url);
  expect(init?.method).toBe(method);
  expect(init?.credentials).toBe('same-origin');
  const content = init?.body;
  expect(typeof content).toBe('string');
  expect(typeof content === 'string' && JSON.parse(content) as unknown).toEqual(body);
  const headers = new Headers(init?.headers);
  expect(headers.get('Content-Type')).toBe('application/json');
  expect(headers.get('X-CSRF-Token')).toBe(csrf);
  const key = headers.get(IDEMPOTENCY_KEY_HEADER);
  expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  return key;
}

function submitTwice(button: HTMLElement) {
  const keys = vi.spyOn(crypto, 'randomUUID');
  // Submit twice inside one React batch, before disabled can reach the DOM.
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(keys).toHaveBeenCalledTimes(1);
  keys.mockRestore();
}

test('creates a role without assigners, blocks a second click and focuses the new role', async () => {
  writeFetch.mockResolvedValueOnce(Response.json(created, { status: 201 }));
  listFetch.mockImplementationOnce(() => Promise.resolve(Response.json(list)));
  listFetch.mockImplementation(() => Promise.resolve(Response.json({ items: [...list.items, created] })));
  detailFetch.mockResolvedValueOnce(Response.json(created));
  const { router } = renderAt(path, canManage);
  await screen.findByRole('link', { name: support.name });

  expect(screen.queryByRole('group', { name: 'Who may invite into this role' })).toBeNull();
  submitTwice(fillCreate());

  const heading = await screen.findByRole('heading', { name: created.name, level: 1 });
  expect(router.state.location.pathname).toBe(detailPath(created));
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(heading);
  expect(writeFetch).toHaveBeenCalledTimes(1);
  expectWrite('POST', api, {
    slug: created.slug, name: created.name, description: '', permissions: created.permissions, reason: 'Add a dispatch role',
  });
  await waitFor(() => expect(listFetch).toHaveBeenCalledTimes(2));
});

test('shows slug and reason validation issues and submits neither invalid form', async () => {
  renderAt(path, canManage);
  const slug = await screen.findByRole('textbox', { name: 'Slug' });
  expect(document.getElementById(slug.getAttribute('aria-describedby')!)?.textContent).toContain('2 to 64');
  fill('Name', 'Dispatch');
  fill('Slug', '12-Dispatch');
  fill('Reason', 'New responder role');
  const button = screen.getByRole('button', { name: 'Create role Dispatch' });
  fireEvent.click(button);
  expect(within(button.closest('form')!).getByRole('alert').textContent).toMatch(/lowercase/);

  fill('Slug', 'dispatch');
  fill('Reason', '   ');
  fireEvent.click(button);
  expect(screen.getByRole('alert').textContent).toMatch(/Enter a reason/);
  expect(writeFetch).not.toHaveBeenCalled();
});

test('keeps a list load alert visible after create validation fails', async () => {
  listFetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
  renderAt(path, canManage);

  const listAlert = await screen.findByRole('alert');
  expect(listAlert.textContent).toBe('Something went wrong. Try again.');
  const create = screen.getByRole('button', { name: 'Create role' });
  fill('Slug', 'dispatch');
  fireEvent.click(create);

  expect(within(create.closest('form')!).getByRole('alert').textContent).toMatch(/Enter a name/);
  expect(screen.getAllByRole('alert')).toContain(listAlert);
  expect(writeFetch).not.toHaveBeenCalled();
});

test.each([500, 200])('shows loading and the settled assigner catalog state for HTTP %s', async (status) => {
  let respond!: (response: Response) => void;
  listFetch.mockReturnValueOnce(new Promise<Response>((resolve) => { respond = resolve; }));
  renderAt(detailPath(support), ['roles.manage'], true);
  const assigners = within(await screen.findByRole('group', { name: 'Who may invite into this role' }));

  expect(assigners.getByText('Loading roles…')).toBeDefined();
  expect(assigners.queryByText('None')).toBeNull();
  respond(status === 200 ? Response.json({ items: [] }) : new Response(null, { status }));
  if (status === 500) {
    expect((await assigners.findByRole('alert')).textContent).toBe('Could not load roles that may invite.');
    expect(assigners.queryByText('None')).toBeNull();
  } else {
    expect(await assigners.findByText('None')).toBeDefined();
    expect(assigners.queryByRole('alert')).toBeNull();
  }
});

test('groups the full permission catalog and disables only permissions the actor lacks', async () => {
  renderAt(path, canManage);
  const drivers = within(await screen.findByRole('group', { name: 'drivers' }));

  expect(screen.getAllByRole('checkbox')).toHaveLength(ADMIN_PERMISSIONS.length);
  expect(drivers.getByRole<HTMLInputElement>('checkbox', { name: 'drivers.view' }).disabled).toBe(false);
  expect(drivers.getByRole<HTMLInputElement>('checkbox', { name: 'drivers.ban' }).disabled).toBe(true);
  expect(screen.getByText('You can only grant permissions you hold.')).toBeDefined();
});

test('lets a super admin grant any permission and includes only chosen non-system assigners', async () => {
  writeFetch.mockResolvedValueOnce(Response.json(created, { status: 201 }));
  detailFetch.mockResolvedValueOnce(Response.json(created));
  renderAt(path, ['roles.manage'], true);
  const assigners = within(await screen.findByRole('group', { name: 'Who may invite into this role' }));
  const available = await assigners.findAllByRole('checkbox');

  expect(available.map((checkbox) => (checkbox as HTMLInputElement).value)).toEqual([support.id]);
  const button = fillCreate();
  const ban = screen.getByRole<HTMLInputElement>('checkbox', { name: 'drivers.ban' });
  expect(ban.disabled).toBe(false);
  fireEvent.click(ban);
  fireEvent.click(available[0]);
  fireEvent.click(button);

  await screen.findByRole('heading', { name: created.name, level: 1 });
  expectWrite('POST', api, {
    slug: created.slug, name: created.name, description: '', permissions: ['drivers.view', 'drivers.ban'],
    assignableByRoleIds: [support.id], reason: 'Add a dispatch role',
  });
});

const forbidden = "You can't grant permissions you don't hold, change a system role, or change who may invite.";
const slugConflict = 'A role with this slug already exists.';

test.each([
  [400, 'Check the role details and try again.'],
  [403, forbidden],
  [409, slugConflict],
  [500, 'Something went wrong. Try again.'],
])('shows the create error for HTTP %s and refetches the list', async (status, message) => {
  writeFetch.mockResolvedValueOnce(new Response(null, { status }));
  const { router } = renderAt(path, canManage);
  await screen.findByRole('link', { name: support.name });
  fireEvent.click(fillCreate());

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  await waitFor(() => expect(listFetch).toHaveBeenCalledTimes(2));
  expect(router.state.location.pathname).toBe(path);
  expect(writeFetch).toHaveBeenCalledTimes(1);
});

test('treats a reordered permission set and trimmed fields as unchanged', async () => {
  renderAt(detailPath(support), canManage);
  await screen.findByRole('heading', { name: support.name, level: 1 });
  const inputs = screen.getAllByRole('checkbox').filter((element) => (element as HTMLInputElement).checked);
  expect(inputs.map((element) => (element as HTMLInputElement).value)).toEqual(['drivers.view', 'users.view']);
  expect(screen.queryByRole('group', { name: 'Who may invite into this role' })).toBeNull();
  fill('Name', '  Support  ');
  fill('Reason', 'Audit the current permissions');
  const button = screen.getByRole('button', { name: 'Save role Support' });
  fireEvent.click(button);

  expect(within(button.closest('form')!).getByRole('alert').textContent).toBe('Nothing to change.');
  expect(writeFetch).not.toHaveBeenCalled();
});

test('preserves an existing assigner during a name-only edit with a failed catalog', async () => {
  const role = { ...support, assignableByRoleIds: [created.id] };
  const name = 'Support desk';
  const reason = 'Clarify the role name';
  detailFetch.mockResolvedValueOnce(Response.json(role));
  listFetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
  writeFetch.mockResolvedValueOnce(Response.json({ ...role, name }));
  const { client } = renderAt(detailPath(role), ['roles.manage'], true);

  await screen.findByRole('button', { name: 'Save role Support' });
  await waitFor(() => expect(client.getQueryState(['roles', 'list'])?.status).toBe('error'));
  fill('Name', name);
  fill('Reason', reason);
  fireEvent.click(screen.getByRole('button', { name: 'Save role Support' }));

  await screen.findByText('Role saved.');
  expectWrite('PATCH', detailApi(role), { name, reason });
});

test('preserves a disabled permission during a name-only edit', async () => {
  const name = 'Support desk';
  const reason = 'Clarify the role name';
  writeFetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  renderAt(detailPath(support), ['roles.manage', 'users.view']);

  const disabledPermission = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'drivers.view' });
  expect(disabledPermission.disabled).toBe(true);
  expect(disabledPermission.checked).toBe(true);
  fill('Name', name);
  fill('Reason', reason);
  fireEvent.click(screen.getByRole('button', { name: 'Save role Support' }));

  expect((await screen.findByRole('alert')).textContent).toBe(forbidden);
  expectWrite('PATCH', detailApi(support), { name, reason });
});

test.each([
  [500, 'Something went wrong. Try again.'],
  [404, 'Role not found.'],
])('handles a background detail failure at HTTP %s without discarding usable drafts', async (status, message) => {
  const { client } = renderAt(detailPath(support), canManage);
  await screen.findByRole('button', { name: 'Save role Support' });
  fill('Name', 'Support desk');
  fill('Reason', 'Clarify the role name');
  detailFetch.mockResolvedValueOnce(new Response(null, { status }));

  await act(() => client.refetchQueries({ queryKey: ['roles', 'detail', support.id] }));

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  if (status === 500) {
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Support desk');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Reason' }).value).toBe('Clarify the role name');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save role Support' }).disabled).toBe(false);
  } else {
    expect(screen.queryByRole('button', { name: 'Save role Support' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete role Support' })).toBeNull();
  }
  expect(writeFetch).not.toHaveBeenCalled();
});

test('sends only changed fields once and renders the returned role in the detail cache', async () => {
  const returned = { ...support, name: 'Rider support', assignedStaffCount: 4 };
  writeFetch.mockResolvedValueOnce(Response.json(returned));
  const { client } = renderAt(detailPath(support), canManage);
  await screen.findByRole('heading', { name: support.name, level: 1 });
  fill('Name', 'Support desk');
  fill('Reason', 'Clarify the role name');
  const save = screen.getByRole('button', { name: 'Save role Support' });
  save.focus();
  submitTwice(save);

  expect(await screen.findByText('Role saved.')).toBe(screen.getByRole('status'));
  const heading = screen.getByRole('heading', { name: returned.name, level: 1 });
  expect(document.activeElement).toBe(heading);
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe(returned.name);
  expect(client.getQueryData(['roles', 'detail', support.id])).toEqual(returned);
  expect(detailFetch).toHaveBeenCalledTimes(1);
  expect(writeFetch).toHaveBeenCalledTimes(1);
  expectWrite('PATCH', detailApi(support), { name: 'Support desk', reason: 'Clarify the role name' });
});

test('replaces changed permission and assigner sets, including self-assignment', async () => {
  writeFetch.mockResolvedValueOnce(Response.json({ ...support, assignableByRoleIds: [support.id], permissions: ['users.view'] }));
  renderAt(detailPath(support), ['roles.manage'], true);
  const assigners = within(await screen.findByRole('group', { name: 'Who may invite into this role' }));
  const self = await assigners.findByRole('checkbox', { name: support.name });
  expect(assigners.getAllByRole('checkbox')).toEqual([self]);
  fireEvent.click(self);
  fireEvent.click(screen.getByRole('checkbox', { name: 'drivers.view' }));
  const button = screen.getByRole('button', { name: 'Save role Support' });

  fireEvent.click(button);
  expect(screen.getByRole('alert').textContent).toMatch(/Enter a reason/);
  expect(writeFetch).not.toHaveBeenCalled();
  fill('Reason', 'Delegate invites to support');
  fireEvent.click(button);

  await screen.findByText('Role saved.');
  expectWrite('PATCH', detailApi(support), {
    permissions: ['users.view'], assignableByRoleIds: [support.id], reason: 'Delegate invites to support',
  });
});

test.each([[403, forbidden], [409, slugConflict]])('shows the edit error for HTTP %s and refetches detail and list', async (status, message) => {
  writeFetch.mockResolvedValueOnce(new Response(null, { status }));
  renderAt(path, canManage);
  fireEvent.click(await screen.findByRole('link', { name: support.name }));
  await screen.findByRole('heading', { name: support.name, level: 1 });
  fill('Slug', 'new_slug');
  fill('Reason', 'Change the slug');
  fireEvent.click(screen.getByRole('button', { name: 'Save role Support' }));

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  await waitFor(() => {
    expect(listFetch).toHaveBeenCalledTimes(2);
    expect(detailFetch).toHaveBeenCalledTimes(2);
  });
});

test('requires a delete reason, submits once, removes cached detail and focuses the list after 204', async () => {
  detailFetch.mockResolvedValueOnce(Response.json(support))
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 404 })));
  writeFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  listFetch.mockImplementation(() => Promise.resolve(Response.json({ items: [system, superAdmin] })));
  const { client, router } = renderAt(detailPath(support), canManage);
  const navigate = router.navigate.bind(router);
  let finishNavigation!: () => void;
  const pendingNavigation = new Promise<void>((resolve) => { finishNavigation = resolve; });
  const redirect = vi.spyOn(router, 'navigate').mockImplementationOnce(async (to, options) => {
    await pendingNavigation;
    await navigate(to, options);
  });
  const button = await screen.findByRole('button', { name: 'Delete role Support' });

  fireEvent.click(button);
  expect(screen.getByRole('alert').textContent).toMatch(/Enter a reason/);
  expect(writeFetch).not.toHaveBeenCalled();
  fill('Reason for deleting Support', '  Retired role  ');
  submitTwice(button);

  try {
    await waitFor(() => expect(redirect).toHaveBeenCalledTimes(1));
    // Keep the detail observer mounted and re-render it before the redirect commits.
    await act(() => navigate(detailPath(support) + '?pending=1'));
    expect(detailFetch).toHaveBeenCalledTimes(1);
  } finally {
    await act(() => {
      finishNavigation();
      return pendingNavigation;
    });
  }

  const heading = await screen.findByRole('heading', { name: 'Roles', level: 1 });
  expect((await screen.findByText('Role deleted.')).getAttribute('role')).toBe('status');
  expect(router.state.location.pathname).toBe(path);
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(heading);
  expect(client.getQueryData(['roles', 'detail', support.id])).toBeUndefined();
  expect(detailFetch).toHaveBeenCalledTimes(1);
  expect(writeFetch).toHaveBeenCalledTimes(1);
  expectWrite('DELETE', detailApi(support), { reason: 'Retired role' });
  expect(screen.queryByRole('link', { name: support.name })).toBeNull();
});

test('evicts the deleted detail when the user leaves before the response', async () => {
  let respond!: (response: Response) => void;
  writeFetch.mockReturnValueOnce(new Promise<Response>((resolve) => { respond = resolve; }));
  const { client } = renderAt(detailPath(support), canManage);
  const button = await screen.findByRole('button', { name: 'Delete role Support' });
  fill('Reason for deleting Support', 'Retired role');
  fireEvent.click(button);
  await waitFor(() => expect(writeFetch).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByRole('link', { name: 'Back to roles' }));
  await screen.findByRole('heading', { name: 'Roles', level: 1 });
  expect(client.getQueryData(['roles', 'detail', support.id])).toEqual(support);
  respond(new Response(null, { status: 204 }));

  await waitFor(() => expect(client.getQueryData(['roles', 'detail', support.id])).toBeUndefined());
  expect(detailFetch).toHaveBeenCalledTimes(1);
});

test('shows the delete conflict and refetches detail and list', async () => {
  writeFetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  const { router } = renderAt(path, canManage);
  fireEvent.click(await screen.findByRole('link', { name: support.name }));
  const button = await screen.findByRole('button', { name: 'Delete role Support' });
  fill('Reason for deleting Support', 'Retired role');
  fireEvent.click(button);

  expect((await within(button.closest('form')!).findByRole('alert')).textContent).toBe('This role is still held by staff or named by an invite.');
  await waitFor(() => {
    expect(listFetch).toHaveBeenCalledTimes(2);
    expect(detailFetch).toHaveBeenCalledTimes(2);
  });
  expect(router.state.location.pathname).toBe(detailPath(support));
});

test('a role write refreshes the shared list in both active role pickers', async () => {
  const renamed = { ...support, name: 'Rider support' };
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const permissions: AdminPermission[] = [...canManage, 'staff.view', 'staff.manage', 'staff.invite'];
  const staff: StaffAccountDetail = {
    id: '123e4567-e89b-42d3-a456-426614174001', email: 'test@lern.example', displayName: 'Dara',
    status: 'active', isSuperAdmin: false, linkedUserId: null, disabledAt: null, createdAt: date,
    roles: [support], activeSessionCount: 0, activeSessions: [],
  };
  const priorFetch = globalThis.fetch;
  vi.stubGlobal('fetch', ((url, init) => {
    if (url === `/admin/staff/${staff.id}`) return Promise.resolve(Response.json(staff));
    if (typeof url === 'string' && url.startsWith('/admin/invites')) {
      return Promise.resolve(Response.json({ items: [], nextCursor: null }));
    }
    return priorFetch(url, init);
  }) satisfies typeof fetch);
  writeFetch.mockResolvedValueOnce(Response.json(renamed));

  const staffView = within(renderAt(`/staff/${staff.id}`, permissions, false, client).view.container);
  const invitesView = within(renderAt('/invites', permissions, false, client).view.container);
  await staffView.findByRole('checkbox', { name: support.name });
  await invitesView.findByRole('option', { name: support.name });

  const rolesView = within(renderAt(detailPath(support), permissions, false, client).view.container);
  await rolesView.findByRole('heading', { name: support.name, level: 1 });
  expect(listFetch).toHaveBeenCalledTimes(1);
  listFetch.mockImplementation(() => Promise.resolve(Response.json({ items: [renamed, system, superAdmin] })));
  fill('Name', renamed.name, rolesView);
  fill('Reason', 'Clarify the role name', rolesView);
  fireEvent.click(rolesView.getByRole('button', { name: 'Save role Support' }));

  expect(await staffView.findByRole('checkbox', { name: renamed.name })).toBeDefined();
  expect(await invitesView.findByRole('option', { name: renamed.name })).toBeDefined();
  expect(listFetch).toHaveBeenCalledTimes(2);
});
