import type { AdminPermission, AdminRideDetail, AdminRideFlag, AdminRideFlagsPage, StaffMeResponse } from '@lern/contracts';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey, setSession } from '../auth/api';
import { strings } from '../strings/strings';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const otherStaffId = '123e4567-e89b-42d3-a456-426614174099';
const rideId = '123e4567-e89b-42d3-a456-42661417401a';
const otherRideId = '123e4567-e89b-42d3-a456-42661417401b';
const date = '2026-12-09T08:00:00.000Z';
const later = '2026-12-09T08:12:05.000Z';
const shown = (value: string) => new Date(value).toLocaleString();
const flagId = '12';
const otherFlagId = '13';

const openFlag: AdminRideFlag = {
  id: flagId,
  rideId,
  rideStatus: 'in_progress',
  reason: 'no_heartbeat',
  createdAt: date,
  resolvedAt: null,
  resolvedByName: null,
  resolutionReason: null,
};
const otherOpenFlag: AdminRideFlag = {
  ...openFlag,
  id: otherFlagId,
  rideId: otherRideId,
  reason: 'over_cap',
};
const resolvedFlag: AdminRideFlag = {
  ...openFlag,
  resolvedAt: later,
  resolvedByName: 'Sokha',
  resolutionReason: 'Driver called in',
};
const resolvedByOther: AdminRideFlag = {
  ...openFlag,
  resolvedAt: later,
  resolvedByName: 'Dara',
  resolutionReason: 'Other reason',
};
const flagsPage = (items: AdminRideFlag[], nextCursor: string | null = null): AdminRideFlagsPage => ({ items, nextCursor });

const rideDetail: AdminRideDetail = {
  id: rideId,
  status: 'completed',
  vehicleType: 'moto',
  fare: { amountMinor: 7500, currency: 'KHR' },
  createdAt: date,
  distanceM: 2346,
  durationS: 725,
  surgeBp: 12500,
  lines: {
    trip: { amountMinor: 5600, currency: 'KHR' },
    surge: { amountMinor: 1400, currency: 'KHR' },
    bookingFee: { amountMinor: 500, currency: 'KHR' },
  },
  riderId: otherStaffId,
  driverId: otherRideId,
  cancelReason: null,
  timeline: [],
};

const queuePath = '/ride-flags';
const openQueueApi = '/admin/ride-flags?status=open';
const detailPath = `/ride-flags/${flagId}`;
const detailApi = `/admin/ride-flags/${flagId}`;
const resolveApi = `${detailApi}/resolve`;
const otherDetailPath = `/ride-flags/${otherFlagId}`;
const otherDetailApi = `/admin/ride-flags/${otherFlagId}`;
const ridePath = `/rides/${rideId}`;
const rideApi = `/admin/rides/${rideId}`;
const flagBoth: AdminPermission[] = ['rides.view', 'rides.flags.resolve'];
const copy = strings['ride-flags'];

type Reply = () => Response | Promise<Response>;
const replies = new Map<string, Reply[]>();
const fetchMock = vi.fn<typeof fetch>();

// Queued replies per "METHOD url"; the last one repeats
function on(key: string, ...queue: Reply[]) {
  replies.set(key, queue);
}
const json = (body: unknown, status = 200) => () => Response.json(body, { status });
const fail = (status: number) => () => new Response(null, { status });
const conflict = (code?: string) => json({ statusCode: 409, code, message: 'raw server text' }, 409);
const offline: Reply = () => Promise.reject(new TypeError('Failed to fetch'));
function held() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((settle) => { resolve = settle; });
  return { reply: () => promise, resolve: (reply: Reply) => act(async () => resolve(await reply())) };
}

beforeEach(() => {
  replies.clear();
  on(`GET ${detailApi}`, json(openFlag));
  on(`GET ${otherDetailApi}`, json(otherOpenFlag));
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag])));
  on(`GET ${rideApi}`, json(rideDetail));
  on('POST /admin/auth/logout', fail(204));
  on('GET /admin/auth/me', fail(401));
  on('GET /admin/thing', fail(401));
  fetchMock.mockReset().mockImplementation((url, init) => {
    const queue = replies.get(`${init?.method} ${url as string}`);
    if (!queue) return Promise.reject(new Error(`Unexpected API request: ${init?.method} ${url as string}`));
    return Promise.resolve((queue.length > 1 ? queue.shift()! : queue[0])());
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const me = (permissions: AdminPermission[], id = actorId): StaffMeResponse => ({
  staff: { id, permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false },
  csrfToken: 'staff-csrf-token',
});

function renderAt(to: string, permissions: AdminPermission[] = flagBoth) {
  const client = new QueryClient();
  client.setQueryData(meKey, me(permissions));
  const router = createMemoryRouter(routes, { initialEntries: [to] });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return { client, router };
}
type Page = ReturnType<typeof renderAt>;

const requested = () => fetchMock.mock.calls.map(([url]) => url as string);
const reads = (url: string) => fetchMock.mock.calls.filter(([to, init]) => to === url && init?.method === 'GET').length;
const posts = (url: string) => fetchMock.mock.calls
  .filter(([to, init]) => to === url && init?.method === 'POST')
  .map(([, init]) => ({
    url,
    body: JSON.parse(init!.body as string) as unknown,
    key: new Headers(init!.headers).get('Idempotency-Key'),
    csrf: new Headers(init!.headers).get('X-CSRF-Token'),
  }));
const main = () => within(screen.getByRole('main'));
const section = (name: string) => within(main().getByRole('region', { name }));
const value = (term: string, area = main()) => area.getByText(term, { selector: 'dt' }).nextElementSibling!;
const rowTexts = (area = main()) => within(area.getByRole('table')).getAllByRole('row').slice(1).map((row) => row.textContent);
// A write or a late answer acts a few microtasks later
const tick = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }));
const go = (router: Page['router'], to: string) => act(() => router.navigate(to));
const history = async (router: Page['router'], delta: number) => {
  await act(async () => { await router.navigate(delta); });
};
const refetch = (client: QueryClient, queryKey: readonly string[]) => act(() => client.refetchQueries({ queryKey, type: 'active' }));

const searchForm = () => main().getByRole('search');
const statusFilter = () => within(searchForm()).getByRole<HTMLSelectElement>('combobox', { name: copy.status });
const rideField = () => within(searchForm()).getByRole<HTMLInputElement>('textbox', { name: strings.drivers.rideId });
const applyButton = () => within(searchForm()).getByRole<HTMLButtonElement>('button', { name: copy.apply });
const queueStatus = () => main().getByRole('status').textContent;

const resolution = () => section(copy.resolution.title);
const resolutionHeading = () => resolution().getByRole('heading', { level: 2, name: copy.resolution.title });
const resolutionStatus = () => resolution().getByRole('status').textContent;
const resolveButton = () => resolution().getByRole<HTMLButtonElement>('button', { name: copy.resolution.resolve });
const reasonField = () => resolution().getByRole<HTMLTextAreaElement>('textbox', { name: copy.resolution.reason });
const confirmButton = () => resolution().getByRole<HTMLButtonElement>('button', { name: copy.resolution.confirm });
const cancelButton = () => resolution().getByRole<HTMLButtonElement>('button', { name: strings.accountActions.cancel });

async function loadedFlag(id = flagId) {
  await waitFor(() => expect(value(copy.columns.flag).textContent).toBe(id));
}
async function openResolve() {
  fireEvent.click(resolveButton());
  await resolution().findByRole('textbox', { name: copy.resolution.reason });
}
async function openAndRead(api = detailApi) {
  const before = reads(api);
  await openResolve();
  await waitFor(() => expect(reads(api)).toBe(before + 1));
}

// Queue

test('lists open flags by default with exact requests, rows and links', async () => {
  const done: AdminRideFlag = {
    ...otherOpenFlag,
    id: '14',
    resolvedAt: later,
    resolvedByName: 'Sokha',
    resolutionReason: 'Checked',
  };
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag, done])));
  renderAt(queuePath);

  await waitFor(() => expect(queueStatus()).toBe(copy.count(2)));
  expect(requested()).toEqual([openQueueApi]);
  expect(document.title).toBe(strings.app.title(copy.title));
  expect(main().getByRole('heading', { level: 1, name: copy.title }).getAttribute('tabindex')).toBe('-1');
  const table = main().getByRole('table', { name: copy.title });
  expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
    copy.columns.flag,
    copy.columns.why,
    copy.columns.raisedAt,
    copy.columns.ride,
    copy.columns.rideStatus,
    copy.columns.state,
  ]);
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(2);
  const first = within(rows[0]);
  expect(first.getByRole('link', { name: copy.flagLabel(flagId) }).getAttribute('href')).toBe(detailPath);
  expect(first.getByText(copy.reasons.no_heartbeat)).toBeDefined();
  expect(rows[0].querySelector('time')!.dateTime).toBe(date);
  expect(first.getByRole('link', { name: rideId }).getAttribute('href')).toBe(`/rides/${rideId}`);
  expect(rows[0].textContent).toContain(strings.drivers.rideStatuses.in_progress);
  expect(rows[0].textContent).toContain(copy.statuses.open);
  expect(within(rows[1]).getByText(copy.reasons.over_cap)).toBeDefined();
  expect(rows[1].textContent).toContain(copy.resolvedBy('Sokha'));
  expect(rows[1].textContent).toContain(shown(later));
  expect(within(rows[1]).getByRole('link', { name: otherRideId }).getAttribute('href')).toBe(`/rides/${otherRideId}`);
});

test('shows the loading status until the first page answers', async () => {
  const answer = held();
  on(`GET ${openQueueApi}`, answer.reply);
  renderAt(queuePath);

  expect(queueStatus()).toBe(strings.drivers.loading(copy.name));
  await answer.resolve(json(flagsPage([openFlag])));
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
});

test('loads the next page with the cursor and appends its rows', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag], 'next')));
  on(`GET ${openQueueApi}&cursor=next`, json(flagsPage([otherOpenFlag])));
  renderAt(queuePath);

  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  fireEvent.click(main().getByRole('button', { name: 'Load more flags' }));

  await waitFor(() => expect(queueStatus()).toBe(copy.count(2)));
  expect(requested()).toEqual([openQueueApi, `${openQueueApi}&cursor=next`]);
  expect(rowTexts().some((row) => row?.includes(otherRideId))).toBe(true);
});

test('says when no flags match the filters', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([])));
  renderAt(queuePath);

  await waitFor(() => expect(queueStatus()).toBe(copy.empty));
  expect(main().queryByRole('table')).toBeNull();
});

test('words a forbidden first read', async () => {
  on(`GET ${openQueueApi}`, fail(403));
  renderAt(queuePath);

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.forbidden));
  expect(main().queryByRole('table')).toBeNull();
});

test('words a failed first read and retries', async () => {
  on(`GET ${openQueueApi}`, fail(500), json(flagsPage([openFlag])));
  renderAt(queuePath);

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.generic));
  fireEvent.click(main().getByRole('button', { name: strings.drivers.retry }));
  expect(document.activeElement).toBe(main().getByRole('heading', { level: 1, name: copy.title }));

  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(main().queryByRole('alert')).toBeNull();
  expect(reads(openQueueApi)).toBe(2);
});

test('words an unreadable list answer', async () => {
  on(`GET ${openQueueApi}`, json({ surprise: true }));
  renderAt(queuePath);

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.generic));
  expect(main().queryByRole('table')).toBeNull();
});

test('a failed next page keeps the rows and retries the same cursor', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag], 'next')));
  on(`GET ${openQueueApi}&cursor=next`, fail(500), json(flagsPage([otherOpenFlag])));
  renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(main().getByRole('button', { name: 'Load more flags' }));
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.generic));
  expect(rowTexts()).toHaveLength(1);

  fireEvent.click(main().getByRole('button', { name: strings.drivers.retry }));
  await waitFor(() => expect(queueStatus()).toBe(copy.count(2)));
  expect(rowTexts()).toHaveLength(2);
  expect(reads(`${openQueueApi}&cursor=next`)).toBe(2);
});

test('a 403 on refetch drops the cached rows, while a 500 keeps them', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag])), fail(500), fail(403), json(flagsPage([openFlag])));
  const { client } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(applyButton());
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.generic));
  expect(queueStatus()).toBe(copy.count(1));
  expect(main().getByRole('table')).toBeDefined();

  fireEvent.click(applyButton());
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.forbidden));
  expect(main().queryByRole('table')).toBeNull();
  expect(client.getQueryData(['ride-flags', 'list', 'open', undefined])).toBeUndefined();

  fireEvent.click(applyButton());
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(main().getByRole('table')).toBeDefined();
});

// Filters

test('applies filters to the URL and API, trimming and lower-casing the ride ID', async () => {
  on(`GET /admin/ride-flags?status=resolved&rideId=${rideId}`, json(flagsPage([resolvedFlag])));
  on(`GET /admin/ride-flags?status=open&rideId=${rideId}`, json(flagsPage([openFlag])));
  on(`GET /admin/ride-flags`, json(flagsPage([openFlag])));
  const { router } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(statusFilter().value).toBe('open');
  expect(rideField().value).toBe('');

  fireEvent.change(statusFilter(), { target: { value: 'resolved' } });
  fireEvent.change(rideField(), { target: { value: `  ${rideId.toUpperCase()}  ` } });
  applyButton().focus();
  fireEvent.click(applyButton());
  await waitFor(() => expect(router.state.location.search).toBe(`?status=resolved&rideId=${rideId}`));
  await waitFor(() => expect(rideField().value).toBe(rideId));
  expect(statusFilter().value).toBe('resolved');
  expect(document.activeElement).toBe(applyButton());
  expect(requested()).toContain(`/admin/ride-flags?status=resolved&rideId=${rideId}`);

  fireEvent.change(statusFilter(), { target: { value: 'open' } });
  fireEvent.change(rideField(), { target: { value: '   ' } });
  fireEvent.click(applyButton());
  await waitFor(() => expect(router.state.location.search).toBe(''));
  expect(rideField().value).toBe('');
  expect(statusFilter().value).toBe('open');

  fireEvent.change(statusFilter(), { target: { value: 'all' } });
  fireEvent.change(rideField(), { target: { value: rideId } });
  fireEvent.click(applyButton());
  await waitFor(() => expect(router.state.location.search).toBe(`?status=all&rideId=${rideId}`));
  await waitFor(() => expect(requested()).toContain(`/admin/ride-flags?rideId=${rideId}`));

  fireEvent.change(statusFilter(), { target: { value: 'open' } });
  fireEvent.click(applyButton());
  await waitFor(() => expect(router.state.location.search).toBe(`?rideId=${rideId}`));
  await waitFor(() => expect(requested()).toContain(`/admin/ride-flags?status=open&rideId=${rideId}`));

  fireEvent.change(rideField(), { target: { value: '' } });
  fireEvent.click(applyButton());
  await waitFor(() => expect(router.state.location.search).toBe(''));
  await waitFor(() => expect(requested()).toContain(openQueueApi));
});

test('refuses a malformed typed ride ID without changing the URL or sending a request', async () => {
  const { router } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  const before = fetchMock.mock.calls.length;

  fireEvent.change(rideField(), { target: { value: 'not-a-uuid' } });
  fireEvent.click(applyButton());

  const alert = within(searchForm()).getByRole('alert');
  expect(alert.textContent).toBe(copy.invalidRideId);
  expect(rideField().getAttribute('aria-invalid')).toBe('true');
  expect(rideField().getAttribute('aria-describedby')).toBe(alert.id);
  expect(document.activeElement).toBe(rideField());
  expect(router.state.location.search).toBe('');
  await tick();
  expect(fetchMock.mock.calls.length).toBe(before);

  fireEvent.change(rideField(), { target: { value: rideId } });
  fireEvent.click(applyButton());
  await waitFor(() => expect(router.state.location.search).toBe(`?rideId=${rideId}`));
  expect(within(searchForm()).queryByRole('alert')).toBeNull();
});

test('refuses a malformed ride ID in the URL without sending any request', async () => {
  renderAt(`/ride-flags?rideId=not-a-uuid`);
  await tick();

  expect(fetchMock).not.toHaveBeenCalled();
  const alert = within(searchForm()).getByRole('alert');
  expect(alert.textContent).toBe(copy.invalidRideId);
  expect(rideField().value).toBe('not-a-uuid');
  expect(rideField().getAttribute('aria-invalid')).toBe('true');
  expect(rideField().getAttribute('aria-describedby')).toBe(alert.id);
  expect(statusFilter().value).toBe('open');
  expect(queueStatus()).toBe('');
});

test('shows a resolved row with a null name as Resolved by None', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([{
    ...openFlag,
    resolvedAt: later,
    resolvedByName: null,
    resolutionReason: 'Checked',
  }])));
  renderAt(queuePath);

  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(rowTexts()[0]).toContain(copy.resolvedBy(strings.driverVerifications.none));
});

test('reads an unknown status in the URL as Open', async () => {
  on(`GET /admin/ride-flags?status=open&rideId=${rideId}`, json(flagsPage([openFlag])));
  renderAt(`/ride-flags?status=bogus&rideId=${rideId}`);

  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(statusFilter().value).toBe('open');
  expect(rideField().value).toBe(rideId);
  expect(requested()).toEqual([`/admin/ride-flags?status=open&rideId=${rideId}`]);
});

test('Back and Forward restore the rows and the fields', async () => {
  on(`GET /admin/ride-flags?status=resolved&rideId=${rideId}`, json(flagsPage([resolvedFlag])));
  const { router } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.change(statusFilter(), { target: { value: 'resolved' } });
  fireEvent.change(rideField(), { target: { value: rideId } });
  fireEvent.click(applyButton());
  await waitFor(() => expect(router.state.location.search).toBe(`?status=resolved&rideId=${rideId}`));
  await waitFor(() => expect(rowTexts().some((row) => row?.includes(copy.resolvedBy('Sokha')))).toBe(true));

  await history(router, -1);
  await waitFor(() => expect(router.state.location.search).toBe(''));
  expect(statusFilter().value).toBe('open');
  expect(rideField().value).toBe('');
  await waitFor(() => expect(rowTexts().some((row) => row?.includes(copy.statuses.open))).toBe(true));

  await history(router, 1);
  await waitFor(() => expect(router.state.location.search).toBe(`?status=resolved&rideId=${rideId}`));
  expect(statusFilter().value).toBe('resolved');
  expect(rideField().value).toBe(rideId);
  await waitFor(() => expect(rowTexts().some((row) => row?.includes(copy.resolvedBy('Sokha')))).toBe(true));
});

test('clicking the nav entry resets both filters without remounting the form', async () => {
  on(`GET /admin/ride-flags?status=resolved&rideId=${rideId}`, json(flagsPage([resolvedFlag])));
  const { router } = renderAt(`/ride-flags?status=resolved&rideId=${rideId}`);
  await waitFor(() => expect(rideField().value).toBe(rideId));
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  const field = rideField();

  fireEvent.change(rideField(), { target: { value: 'not-a-uuid' } });
  fireEvent.click(applyButton());
  expect(within(searchForm()).getByRole('alert').textContent).toBe(copy.invalidRideId);
  expect(rideField().getAttribute('aria-invalid')).toBe('true');
  expect(router.state.location.search).toBe(`?status=resolved&rideId=${rideId}`);

  fireEvent.click(within(screen.getByRole('navigation')).getByRole('link', { name: copy.title }));

  await waitFor(() => expect(router.state.location.search).toBe(''));
  expect(statusFilter().value).toBe('open');
  expect(rideField().value).toBe('');
  expect(rideField()).toBe(field);
  expect(within(searchForm()).queryByRole('alert')).toBeNull();
  expect(rideField().getAttribute('aria-invalid')).toBe('false');
  await waitFor(() => expect(requested()).toContain(openQueueApi));
});

test('applying the same filters again asks the server again and keeps focus on Apply', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag])), json(flagsPage([openFlag])));
  const { router } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  applyButton().focus();
  fireEvent.click(applyButton());

  await waitFor(() => expect(reads(openQueueApi)).toBe(2));
  expect(document.activeElement).toBe(applyButton());
  expect(router.state.location.search).toBe('');
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
});

test('applying the same filters twice does not add history entries', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag])));
  const { router } = renderAt('/');
  await go(router, queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(applyButton());
  await waitFor(() => expect(reads(openQueueApi)).toBe(2));
  fireEvent.click(applyButton());
  await waitFor(() => expect(reads(openQueueApi)).toBe(3));

  await history(router, -1);
  await waitFor(() => expect(router.state.location.pathname).toBe('/'));
});

test('a staff switch remounts the queue so the previous person’s rows are gone', async () => {
  const listB = held();
  on('GET /admin/auth/me', json(me(flagBoth, otherStaffId)));
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag])), listB.reply);
  const { client } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(rowTexts().some((row) => row?.includes(copy.flagLabel(flagId)))).toBe(true);

  await refetch(client, meKey);

  await waitFor(() => expect(reads(openQueueApi)).toBe(2));
  expect(main().queryByRole('table')).toBeNull();
  expect(main().queryByText(copy.flagLabel(flagId))).toBeNull();
  expect(queueStatus()).toBe(strings.drivers.loading(copy.name));
  await listB.resolve(json(flagsPage([otherOpenFlag])));
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(rowTexts().some((row) => row?.includes(copy.flagLabel(otherFlagId)))).toBe(true);
});

// Detail links and back navigation

test('opens a flag from the filtered queue and its back link returns to that queue', async () => {
  const filtered = `/ride-flags?status=all&rideId=${rideId}`;
  on(`GET /admin/ride-flags?rideId=${rideId}`, json(flagsPage([openFlag])));
  const { router } = renderAt(filtered);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(within(main().getByRole('table')).getByRole('link', { name: copy.flagLabel(flagId) }));
  await loadedFlag();
  const back = main().getByRole('link', { name: copy.back });
  expect(back.getAttribute('href')).toBe(filtered);

  fireEvent.click(back);
  await waitFor(() => expect(router.state.location.search).toBe(`?status=all&rideId=${rideId}`));
  expect(statusFilter().value).toBe('all');
  expect(rideField().value).toBe(rideId);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
});

test('browser Back from a flag returns to the filtered queue', async () => {
  const filtered = `/ride-flags?status=all&rideId=${rideId}`;
  on(`GET /admin/ride-flags?rideId=${rideId}`, json(flagsPage([openFlag])));
  const { router } = renderAt(filtered);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(within(main().getByRole('table')).getByRole('link', { name: copy.flagLabel(flagId) }));
  await loadedFlag();

  await history(router, -1);
  await waitFor(() => expect(router.state.location.search).toBe(`?status=all&rideId=${rideId}`));
  expect(statusFilter().value).toBe('all');
  expect(rideField().value).toBe(rideId);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
});

test('a pasted flag URL goes back to the plain queue', async () => {
  const { router } = renderAt(detailPath);
  await loadedFlag();
  const back = main().getByRole('link', { name: copy.back });
  expect(back.getAttribute('href')).toBe(queuePath);

  fireEvent.click(back);
  await waitFor(() => expect(router.state.location.pathname).toBe(queuePath));
  expect(router.state.location.search).toBe('');
  expect(statusFilter().value).toBe('open');
  expect(rideField().value).toBe('');
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
});

// Permissions

test.each([
  ['neither permission', [] as AdminPermission[]],
  ['only rides.view', ['rides.view'] as AdminPermission[]],
  ['only rides.flags.resolve', ['rides.flags.resolve'] as AdminPermission[]],
])('denies the flag pages, hides the nav entry and sends nothing with %s', async (_case, permissions) => {
  renderAt(queuePath, permissions);
  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: copy.title })).toBeNull();
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();
  cleanup();

  renderAt(detailPath, permissions);
  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: copy.title })).toBeNull();
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('with both permissions the queue and its nav entry right after Rides are shown', async () => {
  renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  const links = within(screen.getByRole('navigation')).getAllByRole('link').map((link) => link.textContent);
  expect(links.slice(links.indexOf(strings.rides.title), links.indexOf(strings.rides.title) + 2)).toEqual([
    strings.rides.title,
    copy.title,
  ]);
  expect(within(screen.getByRole('navigation')).getByRole('link', { name: copy.title }).getAttribute('href')).toBe(queuePath);
});

test.each([
  ['no permissions', [] as AdminPermission[]],
  ['only rides.flags.resolve', ['rides.flags.resolve'] as AdminPermission[]],
])('the ride page denies %s without rides.view', async (_case, permissions) => {
  renderAt(ridePath, permissions);
  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('the ride page links to all flags for the ride only with both permissions', async () => {
  renderAt(ridePath, ['rides.view']);
  await waitFor(() => expect(value(strings.drivers.rideId).textContent).toBe(rideId));
  expect(main().queryByRole('link', { name: copy.ridePageLink })).toBeNull();
  expect(requested().some((url) => url.startsWith('/admin/ride-flags'))).toBe(false);
  cleanup();

  on(`GET /admin/ride-flags?rideId=${rideId}`, json(flagsPage([openFlag])));
  const { router } = renderAt(ridePath, flagBoth);
  await waitFor(() => expect(value(strings.drivers.rideId).textContent).toBe(rideId));
  const link = main().getByRole('link', { name: copy.ridePageLink });
  expect(link.getAttribute('href')).toBe(`/ride-flags?status=all&rideId=${rideId}`);

  fireEvent.click(link);
  await waitFor(() => expect(router.state.location.pathname).toBe(queuePath));
  expect(router.state.location.search).toBe(`?status=all&rideId=${rideId}`);
  expect(statusFilter().value).toBe('all');
  expect(rideField().value).toBe(rideId);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
});

// Detail

test('shows an open flag with its fields and the resolution section', async () => {
  renderAt(detailPath);
  await loadedFlag();

  expect(document.title).toBe(strings.app.title(copy.detail));
  expect(main().getByRole('heading', { level: 1, name: copy.detail }).getAttribute('tabindex')).toBe('-1');
  expect(main().getByRole('link', { name: copy.back }).getAttribute('href')).toBe(queuePath);
  expect(value(copy.columns.flag).textContent).toBe(flagId);
  expect(value(copy.columns.why).textContent).toBe(copy.reasons.no_heartbeat);
  expect(value(copy.columns.raisedAt).querySelector('time')!.dateTime).toBe(date);
  const rideLink = within(value(copy.columns.ride) as HTMLElement).getByRole('link', { name: rideId });
  expect(rideLink.getAttribute('href')).toBe(`/rides/${rideId}`);
  expect(value(copy.rideStatusNow).textContent).toBe(strings.drivers.rideStatuses.in_progress);
  expect(resolutionHeading().getAttribute('tabindex')).toBe('-1');
  expect(resolutionStatus()).toBe('');
  expect(resolveButton().disabled).toBe(false);
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(requested()).toEqual([detailApi]);
});

test.each([
  ['a named staff member', resolvedFlag, 'Sokha'],
  ['a null name', { ...resolvedFlag, resolvedByName: null }, strings.driverVerifications.none],
])('shows a resolved flag (%s) with no form or button', async (_case, flag, by) => {
  on(`GET ${detailApi}`, json(flag));
  renderAt(detailPath);
  await loadedFlag();

  const area = resolution();
  expect(value(copy.resolution.resolvedBy, area).textContent).toBe(by);
  expect(value(copy.resolution.resolvedAt, area).querySelector('time')!.dateTime).toBe(later);
  const reason = value(copy.resolution.reason, area);
  expect(reason.querySelector('bdi')!.textContent).toBe('Driver called in');
  expect(reason.querySelector('bdi')!.className).toBe('note-body');
  expect(area.queryByRole('button')).toBeNull();
  expect(area.queryByRole('textbox')).toBeNull();
});

test.each(['not-an-id', '0', '012', '12345678901234567890'])(
  'rejects malformed flag id %s without a request',
  async (id) => {
    renderAt(`/ride-flags/${id}`);
    expect(screen.getByRole('heading', { name: strings.notFound.title })).toBeDefined();
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test.each([
  ['404', fail(404)],
  ['500', fail(500)],
])('words a flag read that answers %s', async (_case, reply) => {
  on(`GET ${detailApi}`, reply);
  renderAt(detailPath);

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(_case === '404' ? copy.notFound : copy.generic));
  expect(main().getByRole('heading', { level: 1, name: copy.detail })).toBeDefined();
  expect(main().queryByRole('region', { name: copy.resolution.title })).toBeNull();
});

test('retries a failed flag read', async () => {
  on(`GET ${detailApi}`, fail(500), json(openFlag));
  renderAt(detailPath);
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.generic));

  fireEvent.click(main().getByRole('button', { name: strings.drivers.retry }));

  await loadedFlag();
  expect(main().queryByRole('alert')).toBeNull();
  expect(reads(detailApi)).toBe(2);
});

test('two flags in a row share no typed reason or message', async () => {
  on(`POST ${resolveApi}`, fail(500));
  const { router } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Private reason' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  await waitFor(() => expect(confirmButton().disabled).toBe(false));

  await go(router, otherDetailPath);
  await loadedFlag(otherFlagId);
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(resolutionStatus()).toBe('');
  expect(resolution().queryByRole('textbox')).toBeNull();

  await openAndRead(otherDetailApi);
  expect(reasonField().value).toBe('');
  expect(resolution().queryByRole('alert')).toBeNull();
});

test('two cached flags keep no step, typed reason or message across a switch', async () => {
  const { router } = renderAt(otherDetailPath);
  await loadedFlag(otherFlagId);
  await go(router, detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Draft' } });

  await go(router, otherDetailPath);
  await loadedFlag(otherFlagId);

  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(main().queryByText('Draft')).toBeNull();
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(resolutionStatus()).toBe('');
  expect(resolveButton()).toBeDefined();
});

// Resolution

test('resolves with a trimmed reason, exact path, key header and the server answer', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(resolvedFlag));
  on(`POST ${resolveApi}`, json(resolvedFlag));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  expect(reads(detailApi)).toBe(2);
  fireEvent.change(reasonField(), { target: { value: '  Driver called in  ' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolved));
  expect(posts(resolveApi)).toEqual([{
    url: resolveApi,
    body: { reason: 'Driver called in' },
    key: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
    csrf: 'staff-csrf-token',
  }]);
  expect(document.activeElement).toBe(resolutionHeading());
  expect(resolution().queryByRole('button')).toBeNull();
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(value(copy.resolution.resolvedBy).textContent).toBe('Sokha');
  expect(value(copy.resolution.resolvedAt).querySelector('time')!.dateTime).toBe(later);
  expect(value(copy.resolution.reason).querySelector('bdi')!.textContent).toBe('Driver called in');
  expect(reads(detailApi)).toBe(3);
});

test('shows the 200 answer when the re-read fails', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), fail(500));
  on(`POST ${resolveApi}`, json(resolvedFlag));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Driver called in' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolved));
  expect(value(copy.resolution.resolvedBy).textContent).toBe('Sokha');
  expect(value(copy.resolution.resolvedAt).querySelector('time')!.dateTime).toBe(later);
  expect(value(copy.resolution.reason).querySelector('bdi')!.textContent).toBe('Driver called in');
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(resolution().queryByRole('button')).toBeNull();
});

test('a resolved flag’s reason leaves the mutation cache on leaving the page', async () => {
  const reason = 'Private resolution note';
  const answer = { ...resolvedFlag, resolutionReason: reason };
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(answer));
  on(`POST ${resolveApi}`, json(answer));
  const { client, router } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: reason } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolved));
  const cachedWrites = () => JSON.stringify(client.getMutationCache().getAll().map(({ state }) => [state.variables, state.data]));
  expect(cachedWrites()).toContain(reason);

  await go(router, '/');

  await waitFor(() => expect(cachedWrites()).not.toContain(reason));
});

test('the step has the question, consequence, required reason and Cancel', async () => {
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();

  expect(resolution().getByRole('heading', { level: 3, name: copy.resolution.question })).toBeDefined();
  expect(resolution().getByText(copy.resolution.consequence)).toBeDefined();
  expect(reasonField().required).toBe(true);
  expect(reasonField().maxLength).toBe(1000);
  expect(cancelButton()).toBeDefined();
  expect(resolution().queryByRole('button', { name: copy.resolution.resolve })).toBeNull();
});

test('after resolving, the queue no longer has the flag', async () => {
  on(`GET ${openQueueApi}`, json(flagsPage([openFlag])), json(flagsPage([])));
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(resolvedFlag));
  on(`POST ${resolveApi}`, json(resolvedFlag));
  const { router } = renderAt(`/ride-flags?status=open`);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(within(main().getByRole('table')).getByRole('link', { name: copy.flagLabel(flagId) }));
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Driver called in' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolved));

  await go(router, '/ride-flags?status=open');
  await waitFor(() => expect(queueStatus()).toBe(copy.empty));
  expect(main().queryByRole('table')).toBeNull();
  expect(reads(openQueueApi)).toBe(2);
});

test('holds the step with no success text while the write is unanswered', async () => {
  const answer = held();
  on(`POST ${resolveApi}`, answer.reply);
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(resolvedFlag));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Driver called in' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(reasonField().readOnly).toBe(true));
  expect(resolutionStatus()).toBe(strings.accountActions.working);
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(confirmButton().disabled).toBe(true);
  expect(cancelButton().disabled).toBe(true);
  expect(document.activeElement).toBe(resolutionHeading());
  expect(posts(resolveApi)).toHaveLength(1);

  await answer.resolve(json(resolvedFlag));
  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolved));
  expect(document.activeElement).toBe(resolutionHeading());
});

test('two clicks before the next render send once', async () => {
  on(`POST ${resolveApi}`, held().reply);
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Driver called in' } });
  const button = confirmButton();

  await act(() => {
    button.click();
    button.click();
    return Promise.resolve();
  });
  await tick();

  expect(posts(resolveApi)).toHaveLength(1);
});

test.each([['empty', ''], ['blank', '   '], ['too long', 'a'.repeat(1001)]])(
  'refuses a %s reason, focuses the field and sends nothing',
  async (_case, text) => {
    renderAt(detailPath);
    await loadedFlag();
    await openAndRead();
    fireEvent.change(reasonField(), { target: { value: text } });

    fireEvent.click(confirmButton());

    const error = resolution().getByRole('alert');
    expect(error.textContent).toBe(strings.accountActions.invalidReason);
    expect(reasonField().getAttribute('aria-invalid')).toBe('true');
    expect(reasonField().getAttribute('aria-describedby')).toBe(error.id);
    expect(document.activeElement).toBe(reasonField());
    await tick();
    expect(posts(resolveApi)).toEqual([]);
  },
);

test('Cancel sends nothing and moves focus to the heading', async () => {
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Draft' } });

  fireEvent.click(cancelButton());

  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(document.activeElement).toBe(resolutionHeading());
  expect(resolveButton()).toBeDefined();
  await tick();
  expect(posts(resolveApi)).toEqual([]);
});

test('a 409 already resolved re-reads, shows the other decision and alert, and no success', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(resolvedByOther));
  on(`POST ${resolveApi}`, conflict('FLAG_ALREADY_RESOLVED'));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.alreadyResolved));
  expect(value(copy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(value(copy.resolution.reason).querySelector('bdi')!.textContent).toBe('Other reason');
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(resolution().queryByRole('button')).toBeNull();
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(reads(detailApi)).toBe(3);
  await tick();
  expect(resolutionStatus()).toBe('');
});

test('a refused alert is replaced when a refetch shows it resolved', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(openFlag), json(resolvedByOther));
  on(`POST ${resolveApi}`, fail(429));
  const { client } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.refused));
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
  await refetch(client, ['ride-flags']);
  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolvedMeanwhile));
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(value(copy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(resolution().queryByRole('textbox')).toBeNull();
});

test('a refetch showing the flag resolved closes the step and says so', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(resolvedByOther));
  const { client } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  await refetch(client, ['ride-flags']);

  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolvedMeanwhile));
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(value(copy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(resolutionHeading());
  await tick();
  expect(posts(resolveApi)).toEqual([]);
});

test('a 403 asks /me again and shows the forbidden alert', async () => {
  on(`POST ${resolveApi}`, fail(403));
  on('GET /admin/auth/me', json(me(flagBoth)));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.forbidden));
  expect(reads('/admin/auth/me')).toBe(1);
  expect(reasonField().value).toBe('Mine');
  expect(resolutionStatus()).not.toBe(copy.resolution.resolved);
  expect(posts(resolveApi)).toHaveLength(1);
});

test('a 404 shows Flag not found. and keeps the reason while the flag is still open', async () => {
  on(`POST ${resolveApi}`, fail(404));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.notFound));
  expect(reasonField().value).toBe('Mine');
  expect(posts(resolveApi)).toHaveLength(1);
  expect(reads(detailApi)).toBe(3);
});

test('a refetch showing it resolved after a blank reason says it was resolved meanwhile', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(openFlag), json(resolvedByOther));
  on(`POST ${resolveApi}`, fail(500));
  const { client } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  await waitFor(() => expect(confirmButton().disabled).toBe(false));

  fireEvent.change(reasonField(), { target: { value: '' } });
  fireEvent.click(confirmButton());
  expect(resolution().getByRole('alert').textContent).toBe(strings.accountActions.invalidReason);
  await tick();
  expect(posts(resolveApi)).toHaveLength(1);

  await refetch(client, ['ride-flags']);
  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolvedMeanwhile));
  expect(value(copy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(resolution().queryByRole('textbox')).toBeNull();
});

test.each([
  ['no answer', offline],
  ['500', fail(500)],
  ['an unreadable 200', json({ surprise: true })],
  ['409 unresolved key', conflict('IDEMPOTENCY_OUTCOME_UNRESOLVED')],
  ['409 another code', conflict('OTHER_CODE')],
  ['bare 409', fail(409)],
])('words an unknown resolution outcome (%s)', async (_case, reply) => {
  on(`POST ${resolveApi}`, reply);
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  expect(reasonField().value).toBe('Mine');
  expect(resolutionStatus()).not.toBe(copy.resolution.resolved);
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
});

// Lost answers

test('a lost answer with the flag still open keeps the reason and reuses the key only for the same reason', async () => {
  on(`POST ${resolveApi}`, fail(500), fail(500), fail(500), fail(400), fail(500));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  const send = async (text: string, count: number, alert: string) => {
    fireEvent.change(reasonField(), { target: { value: text } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(posts(resolveApi)).toHaveLength(count));
    await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(alert));
    await waitFor(() => expect(confirmButton().disabled).toBe(false));
  };

  await send('  first  ', 1, copy.resolution.errors.unknown);
  expect(reasonField().value).toBe('  first  ');
  await send('first', 2, copy.resolution.errors.unknown);
  await send('second', 3, copy.resolution.errors.unknown);
  fireEvent.click(cancelButton());
  expect(resolution().queryByRole('textbox')).toBeNull();
  await openAndRead();
  expect(resolution().queryByRole('alert')).toBeNull();
  await send('second', 4, copy.resolution.errors.refused);
  await send('second', 5, copy.resolution.errors.unknown);

  const keys = posts(resolveApi).map((post) => post.key);
  expect(keys[0]).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
  expect(keys[3]).toBe(keys[2]);
  expect(keys[4]).not.toBe(keys[3]);
  expect(posts(resolveApi).map((post) => (post.body as { reason: string }).reason)).toEqual([
    'first', 'first', 'second', 'second', 'second',
  ]);
});

test('a lost answer whose re-read shows it resolved shows the decision and alert, not success', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), json(resolvedByOther));
  on(`POST ${resolveApi}`, offline);
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  expect(value(copy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(resolutionStatus()).toBe('');
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(reads(detailApi)).toBe(3);
});

test('a lost answer whose re-read also fails goes stale until a retry loads', async () => {
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), fail(500), json(openFlag), json(resolvedFlag));
  on(`POST ${resolveApi}`, fail(500), json(resolvedFlag));
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Retry me' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
  const alerts = main().getAllByRole('alert').map((node) => node.textContent);
  expect(alerts).toContain(copy.generic);
  expect(reasonField().value).toBe('Retry me');
  expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(confirmButton());
  await tick();
  expect(posts(resolveApi)).toHaveLength(1);

  fireEvent.click(main().getByRole('button', { name: strings.drivers.retry }));
  await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
  expect(reasonField().value).toBe('Retry me');
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolved));
  const sent = posts(resolveApi);
  expect(sent).toHaveLength(2);
  expect(sent[1].key).toBe(sent[0].key);
});

test('offline, Confirm still sends once and ends in the unknown alert', async () => {
  on(`POST ${resolveApi}`, offline);
  renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  onlineManager.setOnline(false);
  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  expect(posts(resolveApi)).toHaveLength(1);
});

test('a failed detail refetch disables the Resolve button until it loads', async () => {
  on(`GET ${detailApi}`, json(openFlag), fail(500), json(openFlag));
  const { client } = renderAt(detailPath);
  await loadedFlag();

  await refetch(client, ['ride-flags']);

  await waitFor(() => expect(resolveButton().disabled).toBe(true));
  fireEvent.click(main().getByRole('button', { name: strings.drivers.retry }));
  await waitFor(() => expect(resolveButton().disabled).toBe(false));
  expect(reads(detailApi)).toBe(3);
});

// Late answers

test('a write answered after leaving for another flag shows nothing there', async () => {
  const write = held();
  on(`POST ${resolveApi}`, write.reply);
  const { client, router } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Late' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(resolveApi)).toHaveLength(1));

  await go(router, otherDetailPath);
  await loadedFlag(otherFlagId);
  await write.resolve(json(resolvedFlag));
  await waitFor(() => expect(reads(otherDetailApi)).toBe(2));
  await tick();

  expect(value(copy.columns.flag).textContent).toBe(otherFlagId);
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(resolveButton()).toBeDefined();
  expect(client.getQueryData(['ride-flags', otherFlagId, 'detail'])).toEqual(otherOpenFlag);
});

test('a write answered after the detail was refused leaves the cache empty', async () => {
  const write = held();
  const reread = held();
  on(`POST ${resolveApi}`, write.reply);
  on(`GET ${detailApi}`, json(openFlag), json(openFlag), fail(403), reread.reply);
  const { client } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Late' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(resolveApi)).toHaveLength(1));

  await refetch(client, ['ride-flags']);
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.forbidden));
  expect(client.getQueryData(['ride-flags', flagId, 'detail'])).toBeUndefined();
  await write.resolve(json(resolvedFlag));
  await waitFor(() => expect(reads(detailApi)).toBe(4));

  expect(client.getQueryData(['ride-flags', flagId, 'detail'])).toBeUndefined();
  await reread.resolve(json(openFlag));
  await tick();
});

test('a write answered after sign-out leaves no flag data in cache', async () => {
  const write = held();
  on(`POST ${resolveApi}`, write.reply);
  const { client } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Late' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(resolveApi)).toHaveLength(1));

  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
  await write.resolve(json(resolvedFlag));
  await tick();

  // The page may render once more between the cache clear and the sign-in page, leaving an empty query behind
  const left = client.getQueryCache().findAll({ queryKey: ['ride-flags'] }).filter(({ state }) => state.data !== undefined);
  expect(left).toEqual([]);
  expect(screen.queryByText(copy.resolution.resolved)).toBeNull();
});

test('a write answered after a staff switch leaves the new person alone', async () => {
  const write = held();
  on(`POST ${resolveApi}`, write.reply);
  const { client } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Late' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(resolveApi)).toHaveLength(1));

  await act(() => setSession(client, me(flagBoth, otherStaffId)));
  await waitFor(() => expect(reads(detailApi)).toBe(3));
  await loadedFlag();
  expect(resolveButton()).toBeDefined();
  await write.resolve(json(resolvedFlag));
  await tick();

  expect(reads(detailApi)).toBe(3);
  expect(value(copy.columns.flag).textContent).toBe(flagId);
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(resolveButton()).toBeDefined();
  expect(client.getQueryData(['ride-flags', flagId, 'detail'])).toEqual(openFlag);
});

test('leaving mid-write and coming back cannot send a second one', async () => {
  const write = held();
  on(`POST ${resolveApi}`, write.reply);
  const { router } = renderAt(detailPath);
  await loadedFlag();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Once' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(resolveApi)).toHaveLength(1));

  await go(router, queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  await go(router, detailPath);
  await loadedFlag();
  await waitFor(() => expect(reads(detailApi)).toBeGreaterThanOrEqual(3));

  expect(resolveButton().disabled).toBe(true);
  fireEvent.click(resolveButton());
  await tick();
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(posts(resolveApi)).toHaveLength(1);

  await write.resolve(json(resolvedFlag));
  await tick();
  expect(posts(resolveApi)).toHaveLength(1);
});
