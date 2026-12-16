import { ADMIN_PERMISSIONS, IDEMPOTENCY_KEY_HEADER, type AdminAuditLogItem, type AdminPermission } from '@lern/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey } from '../auth/api';

const previousTimezone = process.env.TZ;
process.env.TZ = 'Asia/Phnom_Penh';

afterAll(() => {
  if (previousTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = previousTimezone;
});

const staffUserId = '123e4567-e89b-42d3-a456-426614174000';
const apiPath = '/admin/audit-logs';
const fetchMock = vi.fn<typeof fetch>();
const entry: AdminAuditLogItem = {
  id: '9007199254740993',
  staffUserId,
  staffEmail: 'dara@lern.example',
  staffDisplayName: 'Dara Sok',
  action: 'staff.disable',
  permission: 'staff.manage',
  targetType: 'staff',
  targetId: '123e4567-e89b-42d3-a456-426614174001',
  reason: 'Account retired',
  ip: '192.0.2.4',
  before: { status: 'active' },
  after: { status: 'disabled' },
  createdAt: '2026-12-09T08:00:00.000Z',
};

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected API request'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderAt(path = '/audit', permissions: AdminPermission[] = ['audit.view']) {
  const client = new QueryClient();
  client.setQueryData(meKey, {
    staff: { id: staffUserId, permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false },
    csrfToken: 'staff-csrf-token',
  });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

test('shows the Audit log link with audit.view and focuses the heading on navigation', () => {
  fetchMock.mockImplementation(() => Promise.resolve(Response.json({ items: [], nextCursor: null })));
  renderAt('/');

  const link = within(screen.getByRole('navigation')).getByRole('link', { name: 'Audit log' });
  expect(link.getAttribute('href')).toBe('/audit');
  fireEvent.click(link);

  const heading = screen.getByRole('heading', { name: 'Audit log', level: 1 });
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(heading);
  expect(link.getAttribute('aria-current')).toBe('page');
});

test('denies /audit and hides its link without audit.view', () => {
  renderAt('/audit', ['audit.export']);

  expect(screen.getByRole('heading', { name: 'Access denied' })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: 'Audit log' })).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('loads the unfiltered audit log and renders all columns and changes', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ items: [entry], nextCursor: null }));
  renderAt();

  const table = await screen.findByRole('table', { name: 'Audit log' });
  expect(within(table).getAllByRole('columnheader').map((header) => header.textContent))
    .toEqual(['Time', 'Staff', 'Action', 'Permission', 'Target', 'Reason', 'Changes']);
  expect(within(table).getAllByRole('columnheader').every((header) => header.getAttribute('scope') === 'col')).toBe(true);
  const localTime = new Date(entry.createdAt).toLocaleString();
  const rowHeader = within(table).getByRole('rowheader', { name: localTime });
  expect(rowHeader.getAttribute('scope')).toBe('row');
  expect(within(rowHeader).getByText(localTime, { selector: 'time' }).getAttribute('datetime')).toBe(entry.createdAt);
  for (const value of [entry.staffDisplayName, entry.staffEmail, entry.action, entry.permission, entry.targetType,
    entry.targetId, entry.reason]) {
    expect(within(table).getByText(value!)).toBeDefined();
  }
  const summary = within(table).getByText(`Show changes for ${entry.action} at ${localTime}`, { selector: 'summary' });
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  expect(within(details).getByText(entry.ip!)).toBeDefined();
  expect([...details.querySelectorAll('pre')].map((pre) => pre.textContent))
    .toEqual([JSON.stringify(entry.before, null, 2), JSON.stringify(entry.after, null, 2)]);
  expect(screen.getByRole('status').textContent).toBe('1 audit entry shown.');
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe(apiPath);
  expect(init?.method).toBe('GET');
  expect(init?.credentials).toBe('same-origin');
  expect(init?.body).toBeUndefined();
  const headers = new Headers(init?.headers);
  expect(headers.get('X-CSRF-Token')).toBeNull();
  expect(headers.get(IDEMPOTENCY_KEY_HEADER)).toBeNull();
});

test('shows placeholders for missing row values and renders JSON as text', async () => {
  const text = '<img src=x onerror=alert(1)>';
  const missing = { ...entry, id: '2', action: 'staff.enable', reason: '', ip: null, before: null, after: null };
  fetchMock.mockResolvedValueOnce(Response.json({
    items: [{ ...entry, before: { text } }, missing],
    nextCursor: null,
  }));
  renderAt();

  const table = await screen.findByRole('table', { name: 'Audit log' });
  const [, populatedRow, missingRow] = within(table).getAllByRole('row');
  fireEvent.click(populatedRow.querySelector('summary')!);
  expect(populatedRow.querySelector('pre')?.textContent).toBe(JSON.stringify({ text }, null, 2));
  expect(populatedRow.querySelector('img')).toBeNull();
  fireEvent.click(missingRow.querySelector('summary')!);
  expect(within(missingRow).getAllByText('—')).toHaveLength(4);
});

test('announces an empty audit log', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  renderAt();

  expect(await screen.findByText('No audit entries match.')).toBe(screen.getByRole('status'));
  expect(screen.queryByRole('table')).toBeNull();
});

function setFilter(label: string, value: string) {
  const field = screen.getByLabelText(label);
  fireEvent.change(field, { target: { value } });
  return field;
}

function search() {
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
}

function expectSearch(index: number, expected: Record<string, string>) {
  const [path] = fetchMock.mock.calls[index - 1] ?? [];
  if (typeof path !== 'string') throw new Error(`Expected a URL string for request ${index}`);
  const url = new URL(path, 'https://lern.example');
  expect(url.pathname).toBe(apiPath);
  expect([...url.searchParams].sort()).toEqual(Object.entries(expected).sort());
}

test('submits trimmed filters and inclusive local minute bounds only on Search', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [entry], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  renderAt();
  await screen.findByText('No audit entries match.');

  const start = '2026-12-09T08:00';
  const end = '2026-12-09T08:01';
  setFilter('Staff user ID', `  ${staffUserId}  `);
  setFilter('Action', '  staff disable & review +  ');
  const permission = setFilter('Permission', 'staff.manage');
  expect(within(permission).getAllByRole('option').map((option) => (option as HTMLOptionElement).value))
    .toEqual(['', ...ADMIN_PERMISSIONS]);
  expect(within(permission).getByRole('option', { name: 'Any permission' })).toBeDefined();
  setFilter('Target type', '  staff  ');
  setFilter('Target ID', '  ');
  const from = setFilter('From', start);
  const to = setFilter('To', end);
  for (const field of [from, to]) {
    expect(field.getAttribute('type')).toBe('datetime-local');
    const hint = document.getElementById(field.getAttribute('aria-describedby')!);
    expect(hint?.textContent).toContain('local time');
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);

  search();

  await screen.findByText('1 audit entry shown.');
  const filters = {
    staffUserId,
    action: 'staff disable & review +',
    targetType: 'staff',
    from: '2026-12-09T01:00:00.000Z',
    to: '2026-12-09T01:01:59.999Z',
  };
  expectSearch(2, { ...filters, permission: 'staff.manage' });

  setFilter('Permission', '');
  setFilter('Target ID', '  target/1  ');
  search();

  await screen.findByText('No audit entries match.');
  expectSearch(3, { ...filters, targetId: 'target/1' });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

test.each<{ filters: Record<string, string>; message: string }>([
  { filters: { 'Staff user ID': 'invalid' }, message: 'Enter a valid staff user ID (UUID).' },
  { filters: { From: '2026-12-09T08:01', To: '2026-12-09T08:00' }, message: 'From must be at or before To.' },
  { filters: { Action: 'a'.repeat(201) }, message: 'Action must be 200 characters or fewer.' },
])('rejects invalid filters before requesting: $message', async ({ filters, message }) => {
  fetchMock.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  renderAt();
  await screen.findByText('No audit entries match.');
  for (const [label, value] of Object.entries(filters)) setFilter(label, value);

  search();

  expect(screen.getByRole('alert').textContent).toBe(message);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('appends keyed pages and starts at page one when changing or repeating a search', async () => {
  const older = { ...entry, id: '2', action: 'staff.enable', createdAt: '2026-12-09T07:00:00.000Z' };
  fetchMock
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [entry], nextCursor: 'opaque_-next' }))
    .mockResolvedValueOnce(Response.json({ items: [older], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [entry], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [older], nextCursor: null }));
  renderAt();
  await screen.findByText('No audit entries match.');
  setFilter('Target type', 'staff');
  search();

  setFilter('Action', 'draft change');
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));

  await screen.findByText('2 audit entries shown.');
  const table = screen.getByRole('table', { name: 'Audit log' });
  expect(within(table).getAllByRole<HTMLTableRowElement>('row').slice(1).map((row) => row.cells[2].textContent))
    .toEqual([entry.action, older.action]);
  expectSearch(2, { targetType: 'staff' });
  expectSearch(3, { targetType: 'staff', cursor: 'opaque_-next' });
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

  search();

  await screen.findByText('No audit entries match.');
  expectSearch(4, { targetType: 'staff', action: 'draft change' });

  setFilter('Action', '');
  search();

  await screen.findByText('1 audit entry shown.');
  expectSearch(5, { targetType: 'staff' });
  expect(screen.queryByText(older.action)).toBeNull();

  search();

  await screen.findByText(older.action);
  expectSearch(6, { targetType: 'staff' });
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

test('revisiting a cached two-page search fetches and shows only page one', async () => {
  const firstPage = { items: [entry], nextCursor: 'opaque_-next' };
  const older = { ...entry, id: '2', action: 'staff.enable' };
  const secondPage = { items: [older], nextCursor: null };
  const empty = { items: [], nextCursor: null };
  fetchMock
    .mockResolvedValueOnce(Response.json(empty))
    .mockResolvedValueOnce(Response.json(firstPage))
    .mockResolvedValueOnce(Response.json(secondPage))
    .mockResolvedValueOnce(Response.json(empty))
    .mockResolvedValueOnce(Response.json(firstPage))
    .mockResolvedValueOnce(Response.json({ ...secondPage, nextCursor: 'opaque_-third' }));
  renderAt();
  await screen.findByText('No audit entries match.');
  setFilter('Target type', 'staff');
  search();
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
  await screen.findByText('2 audit entries shown.');
  expectSearch(2, { targetType: 'staff' });
  expectSearch(3, { targetType: 'staff', cursor: 'opaque_-next' });

  setFilter('Target type', 'role');
  search();
  await screen.findByText('No audit entries match.');
  expectSearch(4, { targetType: 'role' });

  setFilter('Target type', 'staff');
  search();
  await waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Load more' }).disabled).toBe(false);
  });

  expectSearch(5, { targetType: 'staff' });
  expect(fetchMock).toHaveBeenCalledTimes(5);
  expect(screen.getByRole('status').textContent).toBe('1 audit entry shown.');
  expect(screen.getByText(entry.action)).toBeDefined();
  expect(screen.queryByText(older.action)).toBeNull();
});

test.each([
  [400, 'Check the filters.'],
  [403, 'You do not have permission to view the audit log.'],
  [500, 'Something went wrong. Try again.'],
])('maps HTTP %s to an accessible alert', async (status, message) => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status }));
  renderAt();

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('uses the session path on HTTP 401', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
  renderAt();

  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeDefined();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('keeps earlier rows and can retry after Load more fails', async () => {
  const older = { ...entry, id: '2', action: 'staff.enable' };
  fetchMock
    .mockResolvedValueOnce(Response.json({ items: [entry], nextCursor: 'opaque_-next' }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ items: [older], nextCursor: null }));
  renderAt();

  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));

  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
  expect(screen.getByText(entry.action)).toBeDefined();
  expect(screen.getByRole('status').textContent).toBe('1 audit entry shown.');

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

  await screen.findByText('2 audit entries shown.');
  expect(screen.queryByRole('alert')).toBeNull();
  expectSearch(2, { cursor: 'opaque_-next' });
  expectSearch(3, { cursor: 'opaque_-next' });
});

test('rejects a malformed response', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ items: [entry], nextCursor: 123 }));
  renderAt();

  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
  expect(screen.queryByRole('table')).toBeNull();
});

test('keeps existing entries and refuses a cursor outside the query contract', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ items: [entry], nextCursor: 'invalid/cursor' }));
  renderAt();

  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));

  expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
  expect(screen.getByText(entry.action)).toBeDefined();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('distinguishes disclosure text when two entries share an action and timestamp', async () => {
  const second = { ...entry, id: '9007199254740992' };
  fetchMock.mockResolvedValueOnce(Response.json({ items: [entry, second], nextCursor: null }));
  renderAt();

  const table = await screen.findByRole('table', { name: 'Audit log' });
  const summaries = [...table.querySelectorAll('summary')].map((summary) => summary.textContent);
  expect(summaries).toHaveLength(2);
  expect(new Set(summaries).size).toBe(2);
});
