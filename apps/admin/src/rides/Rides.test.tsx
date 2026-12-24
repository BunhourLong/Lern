import type { AdminPermission, AdminRideDetail, AdminRideTripPoints, StaffMeResponse } from '@lern/contracts';
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey, request } from '../auth/api';
import { strings } from '../strings/strings';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const otherStaffId = '123e4567-e89b-42d3-a456-426614174099';
const rideId = '123e4567-e89b-42d3-a456-42661417401a';
const otherId = '123e4567-e89b-42d3-a456-42661417401b';
const riderId = '123e4567-e89b-42d3-a456-42661417400c';
const driverId = '123e4567-e89b-42d3-a456-42661417400d';
const date = '2026-12-09T08:00:00.000Z';
const later = '2026-12-09T08:12:05.000Z';
const shown = (value: string) => new Date(value).toLocaleString();
const khr = (amountMinor: number) => ({ amountMinor, currency: 'KHR' as const });

const ride: AdminRideDetail = {
  id: rideId, status: 'completed', vehicleType: 'moto', fare: khr(7500), createdAt: date,
  distanceM: 2346, durationS: 725, surgeBp: 12500, lines: { trip: khr(5600), surge: khr(1400), bookingFee: khr(500) },
  riderId, driverId, cancelReason: null,
  timeline: [
    { seq: 1, status: 'searching', actor: 'rider', at: date },
    { seq: 2, status: 'driver_assigned', actor: 'driver', at: later },
  ],
};
const other: AdminRideDetail = { ...ride, id: otherId, driverId: null, status: 'searching', timeline: [] };

// Synthetic; these digits appear in no id or date here
const trip: AdminRideTripPoints = {
  pickup: { lat: 11.56789, lng: 104.91234 },
  dropoff: { lat: 11.57111, lng: 104.92222 },
  points: [
    { lat: 11.56801, lng: 104.91301, recordedAt: date },
    { lat: 11.57003, lng: 104.92107, recordedAt: later },
  ],
  truncated: false,
};
const coordinates = /11\.5[67]\d|104\.9[12]\d/;

const path = `/rides/${rideId}`;
const otherPath = `/rides/${otherId}`;
const detailApi = '/admin' + path;
const tripApi = `${detailApi}/trip-points`;
const all: AdminPermission[] = ['rides.view', 'rides.trip_points.view', 'users.view', 'drivers.view'];
const copy = strings.rides;
const driverCopy = strings.drivers;

type Reply = () => Response | Promise<Response>;
const replies = new Map<string, Reply[]>();
const fetchMock = vi.fn<typeof fetch>();
const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
let printed: unknown[] = [];

// Queued replies per "METHOD url"; the last one repeats
function on(key: string, ...queue: Reply[]) {
  replies.set(key, queue);
}
const json = (body: unknown) => () => Response.json(body);
const fail = (status: number) => () => new Response(null, { status });
const offline: Reply = () => Promise.reject(new TypeError('Failed to fetch'));
function held() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((settle) => { resolve = settle; });
  return { reply: () => promise, resolve: (reply: Reply) => act(async () => resolve(await reply())) };
}

beforeEach(() => {
  replies.clear();
  printed = [];
  for (const method of consoleMethods) {
    const real = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      printed.push(args);
      real(...args);
    });
  }
  on(`GET ${detailApi}`, json(ride));
  on(`GET /admin/rides/${otherId}`, json(other));
  on(`GET ${tripApi}`, json(trip));
  on('POST /admin/auth/logout', fail(204));
  on('GET /admin/auth/me', fail(401));
  on('GET /admin/thing', fail(401));
  fetchMock.mockReset().mockImplementation((url, init) => {
    const queue = replies.get(`${init?.method} ${url as string}`);
    if (!queue) return Promise.reject(new Error('Unexpected API request'));
    return Promise.resolve((queue.length > 1 ? queue.shift()! : queue[0])());
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const me = (permissions: AdminPermission[], id = actorId): StaffMeResponse => ({
  staff: { id, permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false },
  csrfToken: 'staff-csrf-token',
});

function renderAt(to: string, permissions: AdminPermission[] = all) {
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
const tripRequests = () => requested().filter((url) => url.endsWith('/trip-points')).length;
const main = () => within(screen.getByRole('main'));
const section = (name: string) => within(main().getByRole('region', { name }));
const value = (term: string, area = main()) => area.getByText(term, { selector: 'dt' }).nextElementSibling!;
const rowText = (area: ReturnType<typeof section>) => area.getAllByRole('row').slice(1).map((row) => row.textContent);
// A write or a late answer acts a few microtasks later
const tick = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }));
const go = (router: Page['router'], to: string) => act(() => router.navigate(to));
const refetch = (client: QueryClient, queryKey: readonly string[]) => act(() => client.refetchQueries({ queryKey, type: 'active' }));

async function loaded(id = rideId) {
  await waitFor(() => expect(value(driverCopy.rideId).textContent).toBe(id));
}

async function signOutElsewhere(client: QueryClient) {
  await act(() => request(client, '/admin/thing', () => null).catch(() => undefined));
  await screen.findByRole('heading', { name: 'Sign in' });
}
async function signOut() {
  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
}

const showButton = () => section(copy.path.title).getByRole<HTMLButtonElement>('button', { name: copy.path.show });
const hideButton = () => section(copy.path.title).getByRole('button', { name: copy.path.hide });
const pathHeading = () => section(copy.path.title).getByRole('heading', { level: 2 });
const pathStatus = () => section(copy.path.title).getByRole('status').textContent;
async function show() {
  fireEvent.click(showButton());
  await section(copy.path.title).findByRole('img');
}

// Coordinates may be on the page while shown, and nowhere else at any time
function expectNotStored(client: QueryClient, router: Page['router']) {
  expect(JSON.stringify([
    client.getQueryCache().getAll().map((query) => [query.queryKey, query.state.data]),
    client.getMutationCache().getAll().map((mutation) => [mutation.state.variables, mutation.state.data]),
    router.state,
    { ...localStorage },
    { ...sessionStorage },
    document.title,
    printed,
  ])).not.toMatch(coordinates);
}
function expectGone({ client, router }: Page) {
  expect(document.body.innerHTML).not.toMatch(coordinates);
  expect(document.querySelector('svg')).toBeNull();
  expectNotStored(client, router);
}

test.each(['/rides', path])('denies %s and hides the link without rides.view', async (to) => {
  renderAt(to, ['rides.trip_points.view', 'users.view', 'drivers.view']);

  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: copy.title })).toBeNull();
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('lists Rides after Users', () => {
  renderAt('/rides');

  const links = within(screen.getByRole('navigation')).getAllByRole('link').map((link) => link.textContent);
  expect(links.slice(links.indexOf('Users'), links.indexOf('Users') + 2)).toEqual(['Users', 'Rides']);
  expect(main().getByRole('heading', { level: 1, name: 'Rides' }).getAttribute('tabindex')).toBe('-1');
  expect(document.title).toBe(strings.app.title('Rides'));
});

const rideField = () => main().getByRole<HTMLInputElement>('textbox', { name: driverCopy.rideId });
function open(field: HTMLElement, text: string, button: string) {
  fireEvent.change(field, { target: { value: text } });
  fireEvent.click(main().getByRole('button', { name: button }));
}

test('opens a ride by a trimmed, lower-cased ID and refuses anything else', async () => {
  const { router } = renderAt('/rides');

  open(rideField(), 'not-a-ride', copy.open);
  const error = main().getByRole('alert');
  expect(error.textContent).toBe(copy.invalidId);
  expect(rideField().getAttribute('aria-invalid')).toBe('true');
  expect(rideField().getAttribute('aria-describedby')).toBe(error.id);
  expect(document.activeElement).toBe(rideField());
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();

  open(rideField(), `  ${rideId.toUpperCase()}  `, copy.open);
  await loaded();
  expect(router.state.location.pathname).toBe(path);
});

test('the two open-by-ID pages share neither typed text nor an error', async () => {
  const { router } = renderAt('/drivers', all);
  open(main().getByRole('textbox', { name: driverCopy.driverId }), 'typed on drivers', driverCopy.open);
  expect(main().getByRole('alert')).toBeDefined();

  await go(router, '/rides');

  expect(rideField().value).toBe('');
  expect(main().queryByRole('alert')).toBeNull();

  open(rideField(), 'typed on rides', copy.open);
  await go(router, '/drivers');

  expect(main().getByRole<HTMLInputElement>('textbox', { name: driverCopy.driverId }).value).toBe('');
  expect(main().queryByRole('alert')).toBeNull();
});

test('rejects a malformed id before making a request', async () => {
  renderAt('/rides/not-a-uuid');

  expect(screen.getByRole('heading', { name: strings.notFound.title })).toBeDefined();
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('reads an upper-case URL as the same ride', async () => {
  renderAt(`/rides/${rideId.toUpperCase()}`);
  await loaded();

  expect(requested()).toEqual([detailApi]);
});

test('shows the ride, its parties, fare and timeline', async () => {
  renderAt(path);
  await loaded();

  expect(document.title).toBe(strings.app.title('Ride'));
  expect(main().getByRole('heading', { level: 1, name: 'Ride' }).getAttribute('tabindex')).toBe('-1');
  expect(main().getByRole('link', { name: copy.back }).getAttribute('href')).toBe('/rides');
  expect(value('Status').textContent).toBe('Completed');
  expect(value('Vehicle').textContent).toBe('Moto');
  expect(value('Booked at').querySelector('time')!.dateTime).toBe(date);
  expect(within(value('Rider') as HTMLElement).getByRole('link', { name: riderId }).getAttribute('href')).toBe(`/users/${riderId}`);
  expect(within(value('Driver') as HTMLElement).getByRole('link', { name: driverId }).getAttribute('href')).toBe(`/drivers/${driverId}`);
  expect(value('Estimated distance').textContent).toBe('2.35 km');
  expect(value('Estimated duration').textContent).toBe('12 min 5 s');
  expect(value('Cancel reason').textContent).toBe('None');
  const fare = section('Fare');
  expect(['Trip', 'Surge multiplier', 'Surge', 'Booking fee', 'Total'].map((term) => value(term, fare).textContent))
    .toEqual(['KHR 5,600', '1.25×', 'KHR 1,400', 'KHR 500', 'KHR 7,500']);
  const timeline = section('Timeline');
  expect(timeline.getByRole('table', { name: copy.timeline.caption })).toBeDefined();
  expect(timeline.getAllByRole('columnheader').map((cell) => cell.getAttribute('scope'))).toEqual(['col', 'col', 'col', 'col']);
  expect(rowText(timeline)).toEqual([`1SearchingRider${shown(date)}`, `2Driver assignedDriver${shown(later)}`]);
});

test('says when there is no driver or timeline, and words a staff cancel', async () => {
  on(`GET ${detailApi}`, json({
    ...ride, status: 'cancelled', driverId: null, cancelReason: 'driver_restricted',
    timeline: [{ seq: 1, status: 'cancelled', actor: 'admin', at: date }],
  }));
  renderAt(path);
  await loaded();

  expect(value('Driver').textContent).toBe('No driver');
  expect(value('Cancel reason').textContent).toBe('Driver restricted by staff');
  expect(rowText(section('Timeline'))).toEqual([`1CancelledStaff${shown(date)}`]);
  cleanup();

  renderAt(otherPath);
  await loaded(otherId);
  expect(section('Timeline').getByText('No events.')).toBeDefined();
  expect(main().queryByRole('table')).toBeNull();
});

test('words a rider’s cancel reason', async () => {
  on(`GET ${detailApi}`, json({ ...ride, cancelReason: 'waited_too_long' }));
  renderAt(path);
  await loaded();

  expect(value('Cancel reason').textContent).toBe('Waited too long');
});

const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });
test.each([
  // The lines do not add up to the total: each stored number is shown as is
  [khr(100), khr(200), khr(300), khr(9000), ['KHR 100', 'KHR 200', 'KHR 300', 'KHR 9,000']],
  [usd(5), usd(0), usd(100), usd(900719925474099), ['USD 0.05', 'USD 0.00', 'USD 1.00', 'USD 9,007,199,254,740.99']],
])('shows each stored amount of a %j fare', async (tripLine, surge, bookingFee, total, expected) => {
  on(`GET ${detailApi}`, json({ ...ride, fare: total, lines: { trip: tripLine, surge, bookingFee } }));
  renderAt(path);
  await loaded();

  expect(['Trip', 'Surge', 'Booking fee', 'Total'].map((term) => value(term, section('Fare')).textContent)).toEqual(expected);
});

test.each([[10000, '1.00×'], [12500, '1.25×'], [12550, '1.255×'], [12345, '1.2345×'], [100000, '10.00×']])(
  'words a surge of %i basis points as %s',
  async (surgeBp, text) => {
    on(`GET ${detailApi}`, json({ ...ride, surgeBp }));
    renderAt(path);
    await loaded();

    expect(value('Surge multiplier').textContent).toBe(text);
  },
);

test.each([
  [['rides.view'], false, false, false],
  [['rides.view', 'rides.trip_points.view'], true, false, false],
  [['rides.view', 'users.view'], false, true, false],
  [['rides.view', 'drivers.view'], false, false, true],
] as [AdminPermission[], boolean, boolean, boolean][])('with %j offers only what it allows', async (permissions, paths, rider, driver) => {
  renderAt(path, permissions);
  await loaded();

  expect(main().queryByRole('button', { name: copy.path.show }) !== null).toBe(paths);
  expect(section('Trip path').queryByText(copy.path.noPermission) === null).toBe(paths);
  expect(main().queryByRole('link', { name: riderId }) !== null).toBe(rider);
  expect(main().queryByRole('link', { name: driverId }) !== null).toBe(driver);
  expect(value('Rider').textContent).toBe(riderId);
  expect(value('Driver').textContent).toBe(driverId);
  await tick();
  expect(requested()).toEqual([detailApi]);
});

test.each([
  ['403', fail(403), copy.forbidden],
  ['404', fail(404), copy.notFound],
  ['500', fail(500), copy.generic],
  ['offline', offline, copy.generic],
])('words a ride that answers %s, and tries again', async (_case, reply, message) => {
  on(`GET ${detailApi}`, reply, json(ride));
  renderAt(path);
  expect(screen.getByRole('status').textContent).toBe('Loading ride…');
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(message));

  fireEvent.click(main().getByRole('button', { name: driverCopy.retry }));

  await loaded();
});

test('asks for the trip path only on a click, then draws it', async () => {
  const answer = held();
  on(`GET ${tripApi}`, answer.reply);
  const { client, router } = renderAt(path);
  await loaded();
  await tick();
  expect(tripRequests()).toBe(0);
  expect(section('Trip path').getByText(copy.path.audited)).toBeDefined();

  fireEvent.click(showButton());

  expect(document.activeElement).toBe(pathHeading());
  expect(pathStatus()).toBe(copy.path.loading);
  expect(showButton().disabled).toBe(true);
  await answer.resolve(json(trip));
  const area = section('Trip path');
  const drawing = area.getByRole('img', { name: copy.path.drawing });
  expect(drawing.querySelector('path')!.getAttribute('d')).toMatch(/^M [\d.]+ [\d.]+( L [\d.]+ [\d.]+){2}$/);
  expect(drawing.querySelector('circle')).not.toBeNull();
  expect(drawing.querySelector('rect')).not.toBeNull();
  expect(area.getByText(copy.path.legend)).toBeDefined();
  expect(area.queryByText(copy.path.truncated(2))).toBeNull();
  expect(area.queryByText(copy.path.empty)).toBeNull();
  expect(value('Pickup', area).textContent).toBe('11.56789, 104.91234');
  expect(value('Drop-off', area).textContent).toBe('11.57111, 104.92222');
  expect(value('Recorded positions', area).textContent).toBe('2');
  expect(value('First recorded', area).textContent).toBe(shown(date));
  expect(value('Last recorded', area).textContent).toBe(shown(later));
  expect(pathStatus()).toBe(copy.path.shown(2));
  expect(tripRequests()).toBe(1);
  expectNotStored(client, router);
});

test('two clicks before the next render ask once', async () => {
  on(`GET ${tripApi}`, held().reply);
  renderAt(path);
  await loaded();

  const button = showButton();
  await act(() => {
    button.click();
    button.click();
    return Promise.resolve();
  });
  await tick();

  expect(tripRequests()).toBe(1);
});

test('hiding forgets the path, and showing again asks again', async () => {
  const page = renderAt(path);
  await loaded();
  await show();

  hideButton().focus();
  fireEvent.click(hideButton());

  expect(document.activeElement).toBe(pathHeading());
  expect(pathStatus()).toBe('');
  expectGone(page);
  await show();
  expect(tripRequests()).toBe(2);
});

test.each([
  ['403', fail(403), copy.path.noPermission],
  ['500', fail(500), copy.path.failed],
  ['offline', offline, copy.path.failed],
  ['an unreadable answer', json({ ...trip, pickup: { lat: 11.56789, lng: 0 } }), copy.path.failed],
])('words a trip path that answers %s, keeps the page and lets it be asked again', async (_case, reply, message) => {
  on(`GET ${tripApi}`, reply, json(trip));
  on('GET /admin/auth/me', json(me(all)));
  const { client, router } = renderAt(path);
  await loaded();

  fireEvent.click(showButton());

  await waitFor(() => expect(section('Trip path').getByRole('alert').textContent).toBe(message));
  await tick();
  expect(value(driverCopy.rideId).textContent).toBe(rideId);
  expect(requested().includes('/admin/auth/me')).toBe(message === copy.path.noPermission);
  expect(requested().filter((url) => url === detailApi)).toHaveLength(1);
  expect(tripRequests()).toBe(1);
  expectNotStored(client, router);
  await show();
  expect(section('Trip path').queryByRole('alert')).toBeNull();
});

test('a 404 for the trip path reads the ride again, and the page follows', async () => {
  on(`GET ${detailApi}`, json(ride), fail(404));
  on(`GET ${tripApi}`, fail(404));
  renderAt(path);
  await loaded();

  fireEvent.click(showButton());

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.notFound));
  expect(main().queryByRole('region')).toBeNull();
});

test('a 404 for the trip path of a ride that still reads says it is not found', async () => {
  on(`GET ${tripApi}`, fail(404));
  renderAt(path);
  await loaded();

  fireEvent.click(showButton());

  await waitFor(() => expect(section('Trip path').getByRole('alert').textContent).toBe(copy.notFound));
  await tick();
  expect(requested().filter((url) => url === detailApi)).toHaveLength(2);
});

test('with no recorded positions, still marks the places', async () => {
  on(`GET ${tripApi}`, json({ ...trip, points: [] }));
  renderAt(path);
  await loaded();
  await show();

  const area = section('Trip path');
  expect(area.getByText(copy.path.empty)).toBeDefined();
  expect(area.getByRole('img').querySelector('path')).toBeNull();
  expect(area.getByRole('img').querySelector('circle')).not.toBeNull();
  expect(area.getByRole('img').querySelector('rect')).not.toBeNull();
  expect(value('Recorded positions', area).textContent).toBe('0');
  expect(area.queryByText('First recorded')).toBeNull();
});

test('says when later positions were left out', async () => {
  on(`GET ${tripApi}`, json({ ...trip, truncated: true }));
  renderAt(path);
  await loaded();
  await show();

  const area = section('Trip path');
  expect(area.getByText(copy.path.truncated(2))).toBeDefined();
  // Later positions exist, so neither the count nor the last time is the ride's
  expect(value('Positions shown', area).textContent).toBe('2');
  expect(value('Last shown', area).textContent).toBe(shown(later));
  expect(area.queryByText('Recorded positions')).toBeNull();
  expect(area.queryByText('Last recorded')).toBeNull();
  expect(pathStatus()).toBe('Trip path shown with the first 2 recorded positions.');
});

// A ride already read renders at once from the cache: only the page's key drops what the last one left
async function readOtherFirst() {
  const page = renderAt(otherPath);
  await loaded(otherId);
  await go(page.router, path);
  await loaded();
  return page;
}
async function openRide() {
  const page = renderAt(path);
  await loaded();
  return page;
}

test.each([['a new ride', openRide], ['a ride already read', readOtherFirst]])(
  'a trip path answered after moving to %s shows nothing there or on the way back',
  async (_case, start) => {
    const answer = held();
    on(`GET ${tripApi}`, answer.reply);
    const page = await start();
    fireEvent.click(showButton());
    await tick();

    await go(page.router, otherPath);
    await loaded(otherId);
    expect(showButton().disabled).toBe(false);
    await answer.resolve(json(trip));
    await tick();

    expectGone(page);
    await go(page.router, path);
    await loaded();
    expectGone(page);
  },
);

const withoutPaths = all.filter((permission) => permission !== 'rides.trip_points.view');
const endings: [string, (page: Page) => Promise<unknown>][] = [
  ['a 401 elsewhere', ({ client }) => signOutElsewhere(client)],
  ['sign-out', signOut],
  ['another staff member', async ({ client }) => {
    on('GET /admin/auth/me', json(me(all, otherStaffId)));
    await refetch(client, meKey);
    await loaded();
  }],
  ['a lost permission', async ({ client }) => {
    on('GET /admin/auth/me', json(me(withoutPaths)));
    await refetch(client, meKey);
    await waitFor(() => expect(main().queryByRole('button', { name: copy.path.hide })).toBeNull());
    await section('Trip path').findByText(copy.path.noPermission);
  }],
];

test.each(endings)('a trip path answered after %s shows nothing', async (_case, end) => {
  const answer = held();
  on(`GET ${tripApi}`, answer.reply);
  const page = await openRide();
  // A stray move would be redirected at once: record every path, not the last one
  const visited: string[] = [];
  page.router.subscribe(({ location }) => visited.push(location.pathname));
  fireEvent.click(showButton());
  await tick();

  await end(page);
  await answer.resolve(json(trip));
  await tick();

  expectGone(page);
  expect(visited.filter((to) => to !== '/login')).toEqual([]);
});

test.each([
  ...endings,
  ['moving to a ride already read and back', async ({ router }: Page) => {
    await go(router, otherPath);
    expect(value(driverCopy.rideId).textContent).toBe(otherId);
    expect(document.body.innerHTML).not.toMatch(coordinates);
    await go(router, path);
    await loaded();
  }],
  ['a refused ride', async ({ client }: Page) => {
    on(`GET ${detailApi}`, fail(403), json(ride));
    await refetch(client, ['rides']);
    await waitFor(() => expect(main().queryByRole('region')).toBeNull());
    // Allowed again: the path does not come back
    await refetch(client, ['rides']);
    await loaded();
  }],
  ['a ride no longer found', async ({ client }: Page) => {
    on(`GET ${detailApi}`, fail(404), json(ride));
    await refetch(client, ['rides']);
    await waitFor(() => expect(main().queryByRole('region')).toBeNull());
    await refetch(client, ['rides']);
    await loaded();
  }],
] as [string, (page: Page) => Promise<unknown>][])('a shown trip path is gone after %s', async (_case, end) => {
  const page = await readOtherFirst();
  await show();

  await end(page);
  await tick();

  expectGone(page);
  expect(tripRequests()).toBe(1);
});

// The session code drops the cached ride on a staff change too: this holds the page's own key to it
test('another staff member sees no path, even with the ride still cached', async () => {
  const page = await openRide();
  await show();

  act(() => { page.client.setQueryData(meKey, me(all, otherStaffId)); });
  await tick();

  expectGone(page);
  expect(value(driverCopy.rideId).textContent).toBe(rideId);
});

test('a lost permission that returns does not bring the path back', async () => {
  const page = await openRide();
  await show();

  on('GET /admin/auth/me', json(me(withoutPaths)), json(me(all)));
  await refetch(page.client, meKey);
  await section('Trip path').findByText(copy.path.noPermission);
  await refetch(page.client, meKey);
  await section('Trip path').findByRole('button', { name: copy.path.show });

  expectGone(page);
  expect(tripRequests()).toBe(1);
});

test('a failed re-read, window focus and reconnect keep the path and ask for no positions again', async () => {
  // Window focus re-reads the session too
  on('GET /admin/auth/me', json(me(all)));
  const { client, router } = await openRide();
  await show();

  on(`GET ${detailApi}`, fail(500));
  await refetch(client, ['rides']);
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(copy.generic));
  try {
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await Promise.resolve();
    });
    await tick();
  } finally {
    focusManager.setFocused(undefined);
  }

  expect(section('Trip path').getByRole('img')).toBeDefined();
  expect(tripRequests()).toBe(1);
  expectNotStored(client, router);
});

test.each([
  ['drivers', driverId, { userId: driverId, vehicleType: 'moto', plate: 'PP 1A-2345', verification: 'verified', availability: 'offline', appliedAt: date }],
  ['users', riderId, { userId: riderId, maskedPhone: '+855•••••432', roles: ['rider'], createdAt: date, devices: [] }],
])('links the current and finished rides on the %s page', async (area, userId, detail) => {
  const api = `/admin/${area}/${userId}`;
  const summary = { status: 'completed', vehicleType: 'moto', fare: khr(7500), createdAt: date };
  on(`GET ${api}`, json(detail));
  on(`GET ${api}/rides`, json({ current: { ...summary, id: otherId, status: 'searching' }, items: [{ ...summary, id: rideId }], nextCursor: null }));
  on(`GET ${api}/verifications`, json({ items: [], nextCursor: null }));
  on(`GET ${api}/ratings`, json({ count: 0, average: null, items: [], nextCursor: null }));
  const { router } = renderAt(`/${area}/${userId}`, ['rides.view', area === 'drivers' ? 'drivers.view' : 'users.view']);

  const current = await screen.findByRole('link', { name: otherId });
  expect(current.getAttribute('href')).toBe(otherPath);
  const finished = within(section('Rides').getByRole('rowheader')).getByRole('link', { name: rideId });
  fireEvent.click(finished);

  await loaded();
  expect(router.state.location.pathname).toBe(path);
});
