import type { AdminPermission, AdminRideDetail, AdminRideDispute, AdminRideDisputesPage, StaffMeResponse } from '@lern/contracts';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey } from '../auth/api';
import { strings } from '../strings/strings';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const otherStaffId = '123e4567-e89b-42d3-a456-426614174099';
const rideId = '123e4567-e89b-42d3-a456-42661417401a';
const otherRideId = '123e4567-e89b-42d3-a456-42661417401b';
const date = '2026-12-09T08:00:00.000Z';
const later = '2026-12-09T08:12:05.000Z';
const shown = (value: string) => new Date(value).toLocaleString();
const disputeId = '1a2b3c4d-1111-4222-8333-444444444444';
const otherDisputeId = '1a2b3c4e-1111-4222-8333-444444444444';

const openDispute: AdminRideDispute = {
  id: disputeId,
  rideId,
  rideStatus: 'in_progress',
  description: 'Trip ended before drop-off.\nFare was charged in full.',
  openedByName: 'Sokha',
  createdAt: date,
  resolvedAt: null,
  resolvedByName: null,
  resolutionReason: null,
};
const otherOpenDispute: AdminRideDispute = {
  ...openDispute,
  id: otherDisputeId,
  rideId: otherRideId,
  description: 'Driver took a longer route.',
  openedByName: 'Dara',
};
const resolvedDispute: AdminRideDispute = {
  ...openDispute,
  resolvedAt: later,
  resolvedByName: 'Sokha',
  resolutionReason: 'Driver called in',
};
const resolvedByOther: AdminRideDispute = {
  ...openDispute,
  resolvedAt: later,
  resolvedByName: 'Dara',
  resolutionReason: 'Other reason',
};
const disputesPage = (items: AdminRideDispute[], nextCursor: string | null = null): AdminRideDisputesPage => ({ items, nextCursor });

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

const queuePath = '/ride-disputes';
const openQueueApi = '/admin/ride-disputes?status=open';
const detailPath = `/ride-disputes/${disputeId}`;
const detailApi = `/admin/ride-disputes/${disputeId}`;
const resolveApi = `${detailApi}/resolve`;
const otherDetailPath = `/ride-disputes/${otherDisputeId}`;
const otherDetailApi = `/admin/ride-disputes/${otherDisputeId}`;
const ridePath = `/rides/${rideId}`;
const rideApi = `/admin/rides/${rideId}`;
const disputeView: AdminPermission[] = ['rides.view', 'disputes.view'];
const resolver: AdminPermission[] = ['rides.view', 'disputes.view', 'disputes.resolve'];
const flagsOnly: AdminPermission[] = ['rides.view', 'rides.flags.resolve'];
const copy = strings['ride-disputes'];
const flagsCopy = strings['ride-flags'];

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
  localStorage.clear();
  sessionStorage.clear();
  on(`GET ${detailApi}`, json(openDispute));
  on(`GET ${otherDetailApi}`, json(otherOpenDispute));
  on(`GET ${openQueueApi}`, json(disputesPage([openDispute])));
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

function renderAt(to: string, permissions: AdminPermission[] = resolver) {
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
const stored = (storage: Storage) => Array.from({ length: storage.length }, (_, index) => {
  const key = storage.key(index)!;
  return `${key}=${storage.getItem(key)}`;
}).join('\n');

const searchForm = () => main().getByRole('search');
const statusFilter = () => within(searchForm()).getByRole<HTMLSelectElement>('combobox', { name: flagsCopy.status });
const rideField = () => within(searchForm()).getByRole<HTMLInputElement>('textbox', { name: strings.drivers.rideId });
const applyButton = () => within(searchForm()).getByRole<HTMLButtonElement>('button', { name: flagsCopy.apply });
const queueStatus = () => main().getByRole('status').textContent;

const resolution = () => section(flagsCopy.resolution.title);
const resolutionHeading = () => resolution().getByRole('heading', { level: 2, name: flagsCopy.resolution.title });
const resolutionStatus = () => resolution().getByRole('status').textContent;
const resolveButton = () => resolution().getByRole<HTMLButtonElement>('button', { name: copy.resolution.resolve });
const reasonField = () => resolution().getByRole<HTMLTextAreaElement>('textbox', { name: flagsCopy.resolution.reason });
const confirmButton = () => resolution().getByRole<HTMLButtonElement>('button', { name: flagsCopy.resolution.confirm });
const cancelButton = () => resolution().getByRole<HTMLButtonElement>('button', { name: strings.accountActions.cancel });
const readOnlyLine = () => resolution().queryByText(copy.resolution.readOnly);

async function loadedDispute(id = disputeId) {
  await waitFor(() => expect(value(copy.columns.dispute).textContent).toBe(id));
}
async function openResolve() {
  fireEvent.click(resolveButton());
  await resolution().findByRole('textbox', { name: flagsCopy.resolution.reason });
}
async function openAndRead(api = detailApi) {
  const before = reads(api);
  await openResolve();
  await waitFor(() => expect(reads(api)).toBe(before + 1));
}

// Queue

test('lists open disputes by default with exact requests, columns, rows and links', async () => {
  const done: AdminRideDispute = {
    ...otherOpenDispute,
    resolvedAt: later,
    resolvedByName: 'Sokha',
    resolutionReason: 'Checked',
  };
  on(`GET ${openQueueApi}`, json(disputesPage([openDispute, done])));
  renderAt(queuePath);

  await waitFor(() => expect(queueStatus()).toBe('2 disputes shown.'));
  expect(copy.count(1)).toBe('1 dispute shown.');
  expect(requested()).toEqual([openQueueApi]);
  expect(document.title).toBe(strings.app.title('Ride disputes'));
  expect(main().getByRole('heading', { level: 1, name: 'Ride disputes' }).getAttribute('tabindex')).toBe('-1');
  const region = main().getByRole('region', { name: 'Ride disputes' });
  expect(region).toBeDefined();
  const table = within(region).getByRole('table', { name: 'Ride disputes' });
  expect(within(table).getByRole('caption').textContent).toBe('Ride disputes');
  expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
    'Dispute',
    'Description',
    'Opened at',
    'Ride',
    'Ride status',
    'State',
  ]);
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(2);
  const first = within(rows[0]);
  expect(first.getByRole('link', { name: 'Dispute 1a2b3c4d' }).getAttribute('href')).toBe(detailPath);
  expect(first.getByRole('link', { name: copy.disputeLabel(disputeId) }).getAttribute('href')).toBe(detailPath);
  const description = rows[0].querySelector('bdi')!;
  expect(description.className).toBe('note-body clamp');
  expect(description.textContent).toBe(openDispute.description);
  expect(rows[0].querySelector('time')!.dateTime).toBe(date);
  expect(first.getByRole('link', { name: rideId }).getAttribute('href')).toBe(`/rides/${rideId}`);
  expect(rows[0].textContent).toContain(strings.drivers.rideStatuses.in_progress);
  expect(rows[0].textContent).toContain(flagsCopy.statuses.open);
  expect(within(rows[1]).getByText('Driver took a longer route.')).toBeDefined();
  expect(rows[1].textContent).toContain(flagsCopy.resolvedBy('Sokha'));
  expect(rows[1].textContent).toContain(shown(later));
  expect(within(rows[1]).getByRole('link', { name: otherRideId }).getAttribute('href')).toBe(`/rides/${otherRideId}`);
});

test('loads the next page with the cursor and appends its rows', async () => {
  on(`GET ${openQueueApi}`, json(disputesPage([openDispute], 'next')));
  on(`GET ${openQueueApi}&cursor=next`, json(disputesPage([otherOpenDispute])));
  renderAt(queuePath);

  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  fireEvent.click(main().getByRole('button', { name: 'Load more disputes' }));

  await waitFor(() => expect(queueStatus()).toBe(copy.count(2)));
  expect(requested()).toEqual([openQueueApi, `${openQueueApi}&cursor=next`]);
  expect(rowTexts().some((row) => row?.includes(otherRideId))).toBe(true);
});

test('says when no disputes match the filters', async () => {
  on(`GET ${openQueueApi}`, json(disputesPage([])));
  renderAt(queuePath);

  await waitFor(() => expect(queueStatus()).toBe('No disputes match these filters.'));
  expect(copy.empty).toBe('No disputes match these filters.');
  expect(main().queryByRole('table')).toBeNull();
});

test('a 403 on refetch drops the cached disputes rows while the flags list stays', async () => {
  on(`GET ${openQueueApi}`, json(disputesPage([openDispute])), fail(403), json(disputesPage([openDispute])));
  const { client } = renderAt(queuePath);
  const flagsKey = ['ride-flags', 'list', 'open', undefined] as const;
  client.setQueryData(flagsKey, { items: [], nextCursor: null });
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(applyButton());
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe('You do not have permission to view ride disputes.'));
  expect(main().queryByRole('table')).toBeNull();
  expect(client.getQueryData(['ride-disputes', 'list', 'open', undefined])).toBeUndefined();
  expect(client.getQueryData(flagsKey)).toBeDefined();

  fireEvent.click(applyButton());
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(main().getByRole('table')).toBeDefined();
});

test('words a failed first read and retries', async () => {
  on(`GET ${openQueueApi}`, fail(500), json(disputesPage([openDispute])));
  renderAt(queuePath);

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe('Something went wrong. Try again.'));
  fireEvent.click(main().getByRole('button', { name: strings.drivers.retry }));
  expect(document.activeElement).toBe(main().getByRole('heading', { level: 1, name: 'Ride disputes' }));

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

// Filters

test('reads filters from the URL and applies them to the request', async () => {
  on(`GET /admin/ride-disputes?rideId=${rideId}`, json(disputesPage([openDispute])));
  renderAt(`/ride-disputes?status=all&rideId=${rideId}`);

  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  expect(statusFilter().value).toBe('all');
  expect(rideField().value).toBe(rideId);
  expect(requested()).toEqual([`/admin/ride-disputes?rideId=${rideId}`]);
});

test('applies filters to the URL and the disputes API, trimming and lower-casing the ride ID', async () => {
  on(`GET /admin/ride-disputes?status=resolved&rideId=${rideId}`, json(disputesPage([resolvedDispute])));
  const { router } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.change(statusFilter(), { target: { value: 'resolved' } });
  fireEvent.change(rideField(), { target: { value: `  ${rideId.toUpperCase()}  ` } });
  fireEvent.click(applyButton());

  await waitFor(() => expect(router.state.location.search).toBe(`?status=resolved&rideId=${rideId}`));
  await waitFor(() => expect(rideField().value).toBe(rideId));
  expect(statusFilter().value).toBe('resolved');
  await waitFor(() => expect(requested()).toContain(`/admin/ride-disputes?status=resolved&rideId=${rideId}`));
});

test('opens a dispute from a filtered queue and both the back link and browser Back return to it', async () => {
  const filtered = `/ride-disputes?status=all&rideId=${rideId}`;
  on(`GET /admin/ride-disputes?rideId=${rideId}`, json(disputesPage([openDispute])));
  const { router } = renderAt(filtered);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(within(main().getByRole('table')).getByRole('link', { name: copy.disputeLabel(disputeId) }));
  await loadedDispute();
  const back = main().getByRole('link', { name: copy.back });
  expect(back.getAttribute('href')).toBe(filtered);

  fireEvent.click(back);
  await waitFor(() => expect(router.state.location.search).toBe(`?status=all&rideId=${rideId}`));
  expect(statusFilter().value).toBe('all');
  expect(rideField().value).toBe(rideId);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(within(main().getByRole('table')).getByRole('link', { name: copy.disputeLabel(disputeId) }));
  await loadedDispute();
  await history(router, -1);
  await waitFor(() => expect(router.state.location.search).toBe(`?status=all&rideId=${rideId}`));
  expect(statusFilter().value).toBe('all');
  expect(rideField().value).toBe(rideId);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
});

test('a pasted dispute URL goes back to the plain queue', async () => {
  const { router } = renderAt(detailPath);
  await loadedDispute();
  const back = main().getByRole('link', { name: 'Back to ride disputes' });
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
  ['only rides.view', ['rides.view'] as AdminPermission[]],
  ['only disputes.view', ['disputes.view'] as AdminPermission[]],
  ['disputes.view + disputes.resolve without rides.view', ['disputes.view', 'disputes.resolve'] as AdminPermission[]],
])('denies the dispute pages, hides the nav entry and sends nothing with %s', async (_case, permissions) => {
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

test('with rides.view and disputes.view the queue and its nav entry right after Stuck-trip flags are shown', async () => {
  renderAt(queuePath, disputeView);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  const navNames = () => within(screen.getByRole('navigation')).getAllByRole('link').map((link) => link.textContent);
  expect(navNames().indexOf(copy.title)).toBe(navNames().indexOf(strings.rides.title) + 1);
  expect(within(screen.getByRole('navigation')).getByRole('link', { name: copy.title }).getAttribute('href')).toBe(queuePath);
  cleanup();

  renderAt(queuePath, ['rides.view', 'rides.flags.resolve', 'disputes.view']);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  const links = navNames();
  const flagsAt = links.indexOf(strings['ride-flags'].title);
  expect(links.slice(flagsAt, flagsAt + 2)).toEqual([strings['ride-flags'].title, copy.title]);
});

test('with rides.view and disputes.view an open dispute is read-only', async () => {
  renderAt(detailPath, disputeView);
  await loadedDispute();

  expect(main().queryByRole('button', { name: copy.resolution.resolve })).toBeNull();
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(readOnlyLine()?.textContent).toBe('Not resolved yet. You can read this dispute but not resolve it.');
  expect(resolution().queryByRole('alert')).toBeNull();
});

test('the same read-only person sees a resolved dispute’s decision without the read-only line', async () => {
  on(`GET ${detailApi}`, json(resolvedDispute));
  renderAt(detailPath, disputeView);
  await loadedDispute();

  const area = resolution();
  expect(value(flagsCopy.resolution.resolvedBy, area).textContent).toBe('Sokha');
  expect(value(flagsCopy.resolution.resolvedAt, area).querySelector('time')!.dateTime).toBe(later);
  expect(value(flagsCopy.resolution.reason, area).querySelector('bdi')!.textContent).toBe('Driver called in');
  expect(area.queryByText(copy.resolution.readOnly)).toBeNull();
  expect(area.queryByRole('button')).toBeNull();
});

test('the ride page links to disputes for this ride only with rides.view and disputes.view, cleanly beside the flags link', async () => {
  renderAt(ridePath, ['rides.view']);
  await waitFor(() => expect(value(strings.drivers.rideId).textContent).toBe(rideId));
  expect(main().queryByRole('link', { name: copy.ridePageLink })).toBeNull();
  expect(main().queryByRole('link', { name: flagsCopy.ridePageLink })).toBeNull();
  expect(requested().some((url) => url.startsWith('/admin/ride-disputes'))).toBe(false);
  cleanup();

  renderAt(ridePath, flagsOnly);
  await waitFor(() => expect(value(strings.drivers.rideId).textContent).toBe(rideId));
  expect(main().getByRole('link', { name: flagsCopy.ridePageLink })).toBeDefined();
  expect(main().queryByRole('link', { name: copy.ridePageLink })).toBeNull();
  cleanup();

  on(`GET /admin/ride-disputes?rideId=${rideId}`, json(disputesPage([openDispute])));
  const { router } = renderAt(ridePath, disputeView);
  await waitFor(() => expect(value(strings.drivers.rideId).textContent).toBe(rideId));
  expect(main().queryByRole('link', { name: flagsCopy.ridePageLink })).toBeNull();
  const link = main().getByRole('link', { name: 'Disputes for this ride' });
  expect(link.getAttribute('href')).toBe(`/ride-disputes?status=all&rideId=${rideId}`);

  fireEvent.click(link);
  await waitFor(() => expect(router.state.location.pathname).toBe(queuePath));
  expect(router.state.location.search).toBe(`?status=all&rideId=${rideId}`);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));
  cleanup();

  renderAt(ridePath, ['rides.view', 'rides.flags.resolve', 'disputes.view']);
  await waitFor(() => expect(value(strings.drivers.rideId).textContent).toBe(rideId));
  const flagsLink = main().getByRole('link', { name: flagsCopy.ridePageLink });
  const disputesLink = main().getByRole('link', { name: copy.ridePageLink });
  expect(flagsLink.parentElement).not.toBe(disputesLink.parentElement);
  expect(flagsLink.parentElement?.tagName).toBe('P');
  expect(disputesLink.parentElement?.tagName).toBe('P');
});

// Detail

test('shows an open dispute with all fields and the resolution section', async () => {
  renderAt(detailPath);
  await loadedDispute();

  expect(document.title).toBe(strings.app.title('Ride dispute'));
  expect(main().getByRole('heading', { level: 1, name: 'Ride dispute' }).getAttribute('tabindex')).toBe('-1');
  expect(main().getByRole('link', { name: copy.back }).getAttribute('href')).toBe(queuePath);
  expect(value(copy.columns.dispute).textContent).toBe(disputeId);
  const description = value(copy.columns.description);
  expect(description.textContent).toBe(openDispute.description);
  expect(description.querySelector('bdi')!.className).toBe('note-body');
  const openedBy = value(copy.openedBy);
  expect(openedBy.querySelector('bdi')!.textContent).toBe('Sokha');
  expect(value(copy.columns.openedAt).querySelector('time')!.dateTime).toBe(date);
  const rideLink = within(value(flagsCopy.columns.ride) as HTMLElement).getByRole('link', { name: rideId });
  expect(rideLink.getAttribute('href')).toBe(`/rides/${rideId}`);
  expect(value(flagsCopy.rideStatusNow).textContent).toBe(strings.drivers.rideStatuses.in_progress);
  expect(resolutionHeading().getAttribute('tabindex')).toBe('-1');
  expect(resolutionStatus()).toBe('');
  expect(resolveButton().disabled).toBe(false);
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(readOnlyLine()).toBeNull();
  expect(requested()).toEqual([detailApi]);
});

test('shows a dispute with no staff opener as Not a staff member', async () => {
  on(`GET ${detailApi}`, json({ ...openDispute, openedByName: null }));
  renderAt(detailPath);
  await loadedDispute();

  const openedBy = value(copy.openedBy);
  expect(openedBy.querySelector('bdi')!.textContent).toBe('Not a staff member');
  expect(copy.notStaff).toBe('Not a staff member');
});

test.each([
  ['a named staff member', resolvedDispute, 'Sokha'],
  ['a null name', { ...resolvedDispute, resolvedByName: null }, strings.driverVerifications.none],
])('shows a resolved dispute (%s) with no form or button', async (_case, dispute, by) => {
  on(`GET ${detailApi}`, json(dispute));
  renderAt(detailPath);
  await loadedDispute();

  const area = resolution();
  expect(value(flagsCopy.resolution.resolvedBy, area).textContent).toBe(by);
  expect(value(flagsCopy.resolution.resolvedAt, area).querySelector('time')!.dateTime).toBe(later);
  const reason = value(flagsCopy.resolution.reason, area);
  expect(reason.querySelector('bdi')!.textContent).toBe('Driver called in');
  expect(reason.querySelector('bdi')!.className).toBe('note-body');
  expect(area.queryByRole('button')).toBeNull();
  expect(area.queryByRole('textbox')).toBeNull();
  expect(area.queryByText(copy.resolution.readOnly)).toBeNull();
});

test.each([
  ['404', fail(404), copy.notFound],
  ['500', fail(500), copy.generic],
])('words a dispute read that answers %s', async (_case, reply, message) => {
  on(`GET ${detailApi}`, reply);
  renderAt(detailPath);

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(message));
  expect(copy.notFound).toBe('Dispute not found. It may not exist, its ride may be older than your role can see, or you took part in that ride.');
  expect(main().getByRole('heading', { level: 1, name: copy.detail })).toBeDefined();
  expect(main().queryByRole('region', { name: flagsCopy.resolution.title })).toBeNull();
});

test.each(['not-an-id', '0', '1a2b3c4d', '1a2b3c4d-1111-4222-8333-44444444444'])(
  'rejects malformed dispute id %s without a request',
  async (id) => {
    renderAt(`/ride-disputes/${id}`);
    expect(screen.getByRole('heading', { name: strings.notFound.title })).toBeDefined();
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test('reads an upper-case URL as the same dispute', async () => {
  renderAt(`/ride-disputes/${disputeId.toUpperCase()}`);
  await loadedDispute();

  expect(requested()).toEqual([detailApi]);
});

test('two disputes in a row share no typed reason or message', async () => {
  on(`POST ${resolveApi}`, fail(500));
  const { router } = renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Private reason' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  await waitFor(() => expect(confirmButton().disabled).toBe(false));

  await go(router, otherDetailPath);
  await loadedDispute(otherDisputeId);
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(resolutionStatus()).toBe('');
  expect(resolution().queryByRole('textbox')).toBeNull();

  await openAndRead(otherDetailApi);
  expect(reasonField().value).toBe('');
  expect(resolution().queryByRole('alert')).toBeNull();
});

test('a write still unanswered on one dispute does not block another', async () => {
  const write = held();
  on(`POST ${resolveApi}`, write.reply);
  const { router } = renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'First' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolutionStatus()).toBe(strings.accountActions.working));

  await go(router, otherDetailPath);
  await loadedDispute(otherDisputeId);
  expect(resolutionStatus()).toBe('');
  expect(resolveButton().disabled).toBe(false);
});

// Resolution

test('resolves with a trimmed reason, exact path, key and CSRF header, then shows the server answer, re-reads the queue and clears the mutation cache on leaving', async () => {
  const answer = held();
  on(`POST ${resolveApi}`, answer.reply);
  on(`GET ${detailApi}`, json(openDispute), json(openDispute), json(resolvedDispute));
  on(`GET ${openQueueApi}`, json(disputesPage([openDispute])), json(disputesPage([])));
  const { client, router } = renderAt(queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.count(1)));

  fireEvent.click(within(main().getByRole('table')).getByRole('link', { name: copy.disputeLabel(disputeId) }));
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: '  Driver called in  ' } });
  fireEvent.click(confirmButton());

  await waitFor(() => expect(posts(resolveApi)).toHaveLength(1));
  expect(posts(resolveApi)).toEqual([{
    url: resolveApi,
    body: { reason: 'Driver called in' },
    key: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
    csrf: 'staff-csrf-token',
  }]);
  await waitFor(() => expect(reasonField().readOnly).toBe(true));
  expect(resolutionStatus()).toBe(strings.accountActions.working);
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(confirmButton().disabled).toBe(true);
  expect(cancelButton().disabled).toBe(true);
  expect(document.activeElement).toBe(resolutionHeading());

  await answer.resolve(json(resolvedDispute));
  await waitFor(() => expect(resolutionStatus()).toBe('Dispute resolved.'));
  expect(copy.resolution.resolved).toBe('Dispute resolved.');
  expect(document.activeElement).toBe(resolutionHeading());
  expect(resolution().queryByRole('button')).toBeNull();
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(value(flagsCopy.resolution.resolvedBy).textContent).toBe('Sokha');
  expect(value(flagsCopy.resolution.resolvedAt).querySelector('time')!.dateTime).toBe(later);
  expect(value(flagsCopy.resolution.reason).querySelector('bdi')!.textContent).toBe('Driver called in');
  expect(reads(detailApi)).toBe(3);

  const cachedWrites = () => JSON.stringify(client.getMutationCache().getAll().map(({ state }) => [state.variables, state.data]));
  expect(cachedWrites()).toContain('Driver called in');
  expect(cachedWrites()).toContain(JSON.stringify(openDispute.description));

  await go(router, queuePath);
  await waitFor(() => expect(queueStatus()).toBe(copy.empty));
  expect(main().queryByRole('table')).toBeNull();
  expect(reads(openQueueApi)).toBe(2);
  await waitFor(() => expect(cachedWrites()).not.toContain('Driver called in'));
  expect(cachedWrites()).not.toContain(JSON.stringify(openDispute.description));
});

test('a 409 DISPUTE_ALREADY_RESOLVED re-reads, shows the other decision and alert, and no success', async () => {
  on(`GET ${detailApi}`, json(openDispute), json(openDispute), json(resolvedByOther));
  on(`POST ${resolveApi}`, conflict('DISPUTE_ALREADY_RESOLVED'));
  renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe('This dispute was already resolved, so your reason was not saved.'));
  expect(copy.resolution.errors.alreadyResolved).toBe('This dispute was already resolved, so your reason was not saved.');
  expect(value(flagsCopy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(value(flagsCopy.resolution.reason).querySelector('bdi')!.textContent).toBe('Other reason');
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(resolution().queryByRole('button')).toBeNull();
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(reads(detailApi)).toBe(3);
  await tick();
  expect(resolutionStatus()).toBe('');
});

test.each([
  ['FLAG_ALREADY_RESOLVED', conflict('FLAG_ALREADY_RESOLVED')],
  ['another code', conflict('OTHER_CODE')],
  ['bare 409', fail(409)],
])('words an unknown resolution outcome on 409 %s', async (_case, reply) => {
  on(`POST ${resolveApi}`, reply);
  renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  expect(copy.resolution.errors.unknown).toBe('The answer did not arrive, so this may or may not have been saved. Check the state shown here. If the dispute is still open, confirming the same reason again is safe.');
  expect(reasonField().value).toBe('Mine');
  expect(resolutionStatus()).not.toBe(copy.resolution.resolved);
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
});

test('a refetch showing the dispute resolved closes the step and says so', async () => {
  on(`GET ${detailApi}`, json(openDispute), json(openDispute), json(resolvedByOther));
  const { client } = renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  await refetch(client, ['ride-disputes']);

  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolvedMeanwhile));
  expect(copy.resolution.resolvedMeanwhile).toBe('This dispute was resolved in the meantime. Your reason was not saved.');
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(value(flagsCopy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(resolution().queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(resolutionHeading());
  await tick();
  expect(posts(resolveApi)).toEqual([]);
});

test('a 403 on the write asks /me again and keeps the page with the forbidden alert and the read-only line', async () => {
  on(`POST ${resolveApi}`, fail(403));
  on('GET /admin/auth/me', json(me(disputeView)));
  renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe('You are no longer permitted to resolve disputes.'));
  expect(copy.resolution.errors.forbidden).toBe('You are no longer permitted to resolve disputes.');
  expect(reads('/admin/auth/me')).toBe(1);
  expect(readOnlyLine()?.textContent).toBe(copy.resolution.readOnly);
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(resolution().queryByRole('button')).toBeNull();
  expect(document.activeElement).toBe(resolutionHeading());
  expect(posts(resolveApi)).toHaveLength(1);
});

test('permission lost by a /me answer closes the open step onto the h2, and permission back shows the button without reopening it', async () => {
  on('GET /admin/auth/me', json(me(disputeView)), json(me(resolver)));
  const { client } = renderAt(detailPath);
  await loadedDispute();
  await openResolve();

  await refetch(client, meKey);

  await waitFor(() => expect(resolution().queryByRole('textbox')).toBeNull());
  expect(readOnlyLine()?.textContent).toBe(copy.resolution.readOnly);
  expect(document.activeElement).toBe(resolutionHeading());
  expect(resolution().queryByRole('button')).toBeNull();

  await refetch(client, meKey);

  await waitFor(() => expect(resolveButton()).toBeDefined());
  expect(readOnlyLine()).toBeNull();
  expect(resolution().queryByRole('textbox')).toBeNull();
});

// Lost answers

test('a lost answer reuses the key for the same reason and a new one for a changed reason', async () => {
  on(`POST ${resolveApi}`, fail(500), fail(500), fail(500));
  renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  const send = async (text: string, count: number) => {
    fireEvent.change(reasonField(), { target: { value: text } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(posts(resolveApi)).toHaveLength(count));
    await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
    await waitFor(() => expect(confirmButton().disabled).toBe(false));
  };

  await send('  first  ', 1);
  await send('first', 2);
  await send('second', 3);

  const keys = posts(resolveApi).map((post) => post.key);
  expect(keys[0]).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
  expect(posts(resolveApi).map((post) => (post.body as { reason: string }).reason)).toEqual(['first', 'first', 'second']);
});

test('a lost answer whose re-read shows it resolved shows the decision and alert, not success', async () => {
  on(`GET ${detailApi}`, json(openDispute), json(openDispute), json(resolvedByOther));
  on(`POST ${resolveApi}`, offline);
  renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Mine' } });

  fireEvent.click(confirmButton());

  await waitFor(() => expect(resolution().getByRole('alert').textContent).toBe(copy.resolution.errors.unknown));
  expect(value(flagsCopy.resolution.resolvedBy).textContent).toBe('Dara');
  expect(main().queryByText(copy.resolution.resolved)).toBeNull();
  expect(resolutionStatus()).toBe('');
  expect(resolution().queryByRole('textbox')).toBeNull();
  expect(reads(detailApi)).toBe(3);
});

test('a write answered after sign-out leaves no dispute data in the cache', async () => {
  const write = held();
  on(`POST ${resolveApi}`, write.reply);
  const { client } = renderAt(detailPath);
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: 'Late' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(resolveApi)).toHaveLength(1));

  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
  await write.resolve(json(resolvedDispute));
  await tick();

  const left = client.getQueryCache().findAll({ queryKey: ['ride-disputes'] }).filter(({ state }) => state.data !== undefined);
  expect(left).toEqual([]);
  expect(screen.queryByText(copy.resolution.resolved)).toBeNull();
});

// Privacy

test('neither the description nor the reason appears in the URL, router state, title or web storage', async () => {
  const description = 'Private description 9f3a';
  const reason = 'Private resolution 7c2d';
  const secretOpen = { ...openDispute, description };
  const secretResolved = { ...resolvedDispute, description, resolutionReason: reason };
  on(`GET ${detailApi}`, json(secretOpen), json(secretOpen), json(secretResolved));
  on(`POST ${resolveApi}`, json(secretResolved));
  on(`GET ${openQueueApi}`, json(disputesPage([secretOpen])));
  const { router } = renderAt(queuePath);
  // Through the queue's link: a pasted URL carries no router state
  fireEvent.click(await main().findByRole('link', { name: copy.disputeLabel(disputeId) }));
  await loadedDispute();
  await openAndRead();
  fireEvent.change(reasonField(), { target: { value: reason } });

  const check = () => {
    const location = router.state.location;
    const places = [
      location.pathname + location.search + location.hash,
      JSON.stringify(router.state),
      document.title,
      stored(localStorage),
      stored(sessionStorage),
    ];
    for (const text of [description, reason]) {
      for (const place of places) expect(place).not.toContain(text);
    }
  };
  check();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(resolutionStatus()).toBe(copy.resolution.resolved));
  check();
});
