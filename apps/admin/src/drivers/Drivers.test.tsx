import type {
  AdminDriverBalance,
  AdminDriverDetail,
  AdminDriverRatingsPage,
  AdminDriverRidesPage,
  AdminDriverVerificationHistoryPage,
  AdminPermission,
} from '@lern/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey } from '../auth/api';
import { strings } from '../strings/strings';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const driverId = '123e4567-e89b-42d3-a456-42661417400c';
const attemptId = '123e4567-e89b-42d3-a456-42661417400a';
const rideId = '123e4567-e89b-42d3-a456-426614174011';
const otherRideId = '123e4567-e89b-42d3-a456-426614174012';
const thirdRideId = '123e4567-e89b-42d3-a456-426614174013';
const date = '2026-12-09T08:00:00.000Z';
const shownDate = new Date(date).toLocaleString();

const driver: AdminDriverDetail = {
  userId: driverId, vehicleType: 'remork', plate: 'PP 1A-2345', verification: 'verified', availability: 'on_trip', appliedAt: date,
};
const attempt: AdminDriverVerificationHistoryPage['items'][number] = {
  id: attemptId, provider: 'manual', status: 'rejected', refusalReason: 'selfie_unclear', createdAt: date, decidedAt: date,
};
const ride = (id: string, amountMinor = 7500, currency: 'KHR' | 'USD' = 'KHR'): AdminDriverRidesPage['items'][number] => ({
  id, status: 'completed', vehicleType: 'moto', fare: { amountMinor, currency }, createdAt: date,
});
const history: AdminDriverVerificationHistoryPage = { items: [attempt], nextCursor: null };
const rides: AdminDriverRidesPage = { current: null, items: [ride(rideId)], nextCursor: null };
const ratings: AdminDriverRatingsPage = {
  count: 2, average: 4.5, items: [{ stars: 4, comment: 'Kind \u202edriver', createdAt: date }], nextCursor: null,
};
const balance: AdminDriverBalance = { balanceMinor: -1500, currency: 'KHR' };

const path = `/drivers/${driverId}`;
const detailApi = '/admin' + path;
const historyApi = `${detailApi}/verifications`;
const ridesApi = `${detailApi}/rides`;
const ratingsApi = `${detailApi}/ratings`;
const balanceApi = `${detailApi}/balance`;
const all: AdminPermission[] = ['drivers.view', 'rides.view', 'users.view', 'ledger.view'];
const copy = strings.drivers;

type Reply = () => Response | Promise<Response>;
const replies = new Map<string, Reply[]>();
const fetchMock = vi.fn<typeof fetch>();

// Queued replies per "METHOD url"; the last one repeats
function on(key: string, ...queue: Reply[]) {
  replies.set(key, queue);
}
const json = (body: unknown) => () => Response.json(body);
const fail = (status: number) => () => new Response(null, { status });

beforeEach(() => {
  replies.clear();
  on(`GET ${detailApi}`, json(driver));
  on(`GET ${historyApi}`, json(history));
  on(`GET ${ridesApi}`, json(rides));
  on(`GET ${ratingsApi}`, json(ratings));
  on(`GET ${balanceApi}`, json(balance));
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
});

function renderAt(to: string, permissions: AdminPermission[] = all) {
  const client = new QueryClient();
  client.setQueryData(meKey, {
    staff: { id: actorId, permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false },
    csrfToken: 'staff-csrf-token',
  });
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

const requested = () => fetchMock.mock.calls.map(([url]) => url as string);
const main = () => within(screen.getByRole('main'));
const section = (name: string) => within(main().getByRole('region', { name }));
const sectionNames = ['Verification history', 'Rides', 'Ratings', 'Balance'];
const rowText = (table: ReturnType<typeof section>) => table.getAllByRole('row').slice(1).map((row) => row.textContent);
const refetch = (client: QueryClient) => act(() => client.refetchQueries({ queryKey: ['drivers'], type: 'active' }));
const value = (term: string) => main().getByText(term, { selector: 'dt' }).nextElementSibling!;

async function loaded() {
  await screen.findByText('PP 1A-2345');
  await waitFor(() => expect(screen.getByRole('main').textContent).not.toContain('Loading'));
}

test.each(['/drivers', path])('denies %s and hides the link without drivers.view', (to) => {
  renderAt(to, ['drivers.verify', 'rides.view', 'users.view', 'ledger.view']);

  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: 'Drivers' })).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('opens a driver by a trimmed, lower-cased ID and refuses anything else', async () => {
  const { router } = renderAt('/drivers');

  expect(screen.getByRole('heading', { name: 'Drivers' }).getAttribute('tabindex')).toBe('-1');
  expect(document.title).toBe(strings.app.title('Drivers'));
  expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Drivers' }).getAttribute('href')).toBe('/drivers');
  const field = main().getByRole('textbox', { name: 'Driver ID' });
  const open = main().getByRole('button', { name: copy.open });
  expect(field.getAttribute('aria-invalid')).toBe('false');

  fireEvent.change(field, { target: { value: 'not-a-driver' } });
  fireEvent.click(open);
  const error = main().getByRole('alert');
  expect(error.textContent).toBe(copy.invalidId);
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(field.getAttribute('aria-describedby')).toBe(error.id);
  expect(document.activeElement).toBe(field);
  expect(router.state.location.pathname).toBe('/drivers');
  expect(fetchMock).not.toHaveBeenCalled();

  fireEvent.change(field, { target: { value: `  ${driverId.toUpperCase()}  ` } });
  fireEvent.click(open);
  await waitFor(() => expect(router.state.location.pathname).toBe(path));
  await screen.findByText('PP 1A-2345');
  expect(requested()).toContain(detailApi);
});

test('rejects a malformed id before making a request', () => {
  renderAt('/drivers/not-a-uuid');

  expect(screen.getByRole('heading', { name: strings.notFound.title })).toBeDefined();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('shows the profile, with the plate isolated', async () => {
  renderAt(path);

  const plate = await screen.findByText('PP 1A-2345');
  expect(plate.tagName).toBe('BDI');
  expect(document.title).toBe(strings.app.title('Driver'));
  expect(main().getByRole('heading', { level: 1, name: 'Driver' }).getAttribute('tabindex')).toBe('-1');
  expect(main().getByRole('link', { name: copy.back }).getAttribute('href')).toBe('/drivers');
  expect(value('Driver ID').textContent).toBe(driverId);
  expect(value('Verification').textContent).toBe('Verified');
  expect(value('Availability').textContent).toBe('On trip');
  expect(value('Vehicle type').textContent).toBe('Remork');
  expect(value('Applied at').querySelector('time')!.dateTime).toBe(date);
});

test.each([
  [['drivers.view'], ['Verification history'], [historyApi]],
  [['drivers.view', 'rides.view'], ['Verification history', 'Rides'], [historyApi, ridesApi]],
  [['drivers.view', 'users.view'], ['Verification history', 'Ratings'], [historyApi, ratingsApi]],
  [['drivers.view', 'ledger.view'], ['Verification history', 'Balance'], [historyApi, balanceApi]],
  [all, sectionNames, [historyApi, ridesApi, ratingsApi, balanceApi]],
] as [AdminPermission[], string[], string[]][])('with %j shows and asks for only those sections', async (permissions, shown, urls) => {
  renderAt(path, permissions);

  await loaded();
  expect(requested()).toEqual([detailApi, ...urls]);
  for (const name of sectionNames) {
    expect(main().queryByRole('heading', { name }) !== null).toBe(shown.includes(name));
  }
});

test('asks for no section before the driver has answered', async () => {
  let resolve!: (response: Response) => void;
  on(`GET ${detailApi}`, () => new Promise<Response>((done) => { resolve = done; }));
  renderAt(path);

  expect(screen.getByRole('status').textContent).toBe('Loading driver…');
  await act(() => Promise.resolve());
  expect(requested()).toEqual([detailApi]);
  expect(main().queryByRole('region')).toBeNull();

  resolve(Response.json(driver));
  await waitFor(() => expect(requested()).toHaveLength(5));
});

test.each([
  [403, 'You do not have permission to view this driver, or this is your own driver account.'],
  [404, 'Driver not found.'],
  [500, copy.generic],
])('shows an HTTP %i driver failure and retries', async (status, message) => {
  on(`GET ${detailApi}`, fail(status), json(driver));
  renderAt(path);

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(requested()).toEqual([detailApi]);
  fireEvent.click(main().getByRole('button', { name: 'Try again' }));
  await screen.findByText('PP 1A-2345');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Driver' }));
});

test.each([403, 404])('a later HTTP %i on the driver hides the profile and the sections', async (status) => {
  on(`GET ${detailApi}`, json(driver), fail(status), fail(500));
  const { client } = renderAt(path);
  await loaded();

  await refetch(client);

  await screen.findByRole('alert');
  expect(main().queryByText('PP 1A-2345')).toBeNull();
  expect(main().queryByRole('region')).toBeNull();

  await refetch(client);

  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(copy.generic));
  expect(main().queryByText('PP 1A-2345')).toBeNull();
  expect(main().queryByRole('region')).toBeNull();
});

test('what a refused driver hid does not come back with a section that then fails', async () => {
  on(`GET ${detailApi}`, json(driver), fail(403), json(driver));
  on(`GET ${ridesApi}`, json(rides), fail(500));
  const { client } = renderAt(path);
  await loaded();
  await refetch(client);
  await screen.findByText(copy.forbidden);

  fireEvent.click(main().getByRole('button', { name: 'Try again' }));
  await loaded();

  await waitFor(() => expect(section('Rides').getByRole('alert').textContent).toBe(copy.generic));
  expect(section('Rides').queryByText(rideId)).toBeNull();
});

test('any other later driver failure keeps what was on screen', async () => {
  on(`GET ${detailApi}`, json(driver), fail(500));
  const { client } = renderAt(path);
  await loaded();

  await refetch(client);

  expect((await screen.findByRole('alert')).textContent).toBe(copy.generic);
  expect(main().getByText('PP 1A-2345')).toBeDefined();
  expect(section('Rides').getByText(rideId)).toBeDefined();
});

test.each([
  [403, copy.forbidden],
  [500, copy.generic],
])('an HTTP %i section leaves the others as they are and retries alone', async (status, message) => {
  on(`GET ${ridesApi}`, fail(status), json(rides));
  renderAt(path);

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  await loaded();
  expect(section('Verification history').getByText('Selfie video is unclear')).toBeDefined();
  expect(section('Ratings').getByText('4 of 5')).toBeDefined();
  expect(section('Balance').getByText('Driver owes KHR 1,500')).toBeDefined();

  fireEvent.click(section('Rides').getByRole('button', { name: 'Try again: rides' }));
  await screen.findByText(rideId);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(main().getByRole('heading', { name: 'Rides' }));
  expect(requested().filter((url) => url === ridesApi)).toHaveLength(2);
  expect(requested()).toHaveLength(6);
});

test.each([
  ['Verification history', historyApi, history, 'Selfie video is unclear'],
  ['Rides', ridesApi, rides, rideId],
  ['Ratings', ratingsApi, ratings, '4 of 5'],
  ['Balance', balanceApi, balance, 'Driver owes KHR 1,500'],
] as const)('%s: a 500 keeps what it showed, a 403 hides it for good', async (name, url, body, text) => {
  on(`GET ${url}`, json(body), fail(500), fail(403), fail(500), json(body));
  const { client } = renderAt(path);
  await loaded();
  await section(name).findByText(text);

  await refetch(client);
  await section(name).findByRole('alert');
  expect(section(name).getByText(text)).toBeDefined();

  await refetch(client);
  await waitFor(() => expect(section(name).getByRole('alert').textContent).toBe(copy.forbidden));
  expect(section(name).queryByText(text)).toBeNull();
  expect(section(name).queryByRole('table')).toBeNull();
  expect(main().getByText('PP 1A-2345')).toBeDefined();

  await refetch(client);
  await waitFor(() => expect(section(name).getByRole('alert').textContent).toBe(copy.generic));
  expect(section(name).queryByText(text)).toBeNull();
  expect(section(name).queryByRole('table')).toBeNull();

  fireEvent.click(section(name).getByRole('button', { name: /^Try again/ }));
  await section(name).findByText(text);
});

test.each([
  ['Verification history', historyApi, { items: [], nextCursor: null }, 'No verification attempts.'],
  ['Rides', ridesApi, { current: null, items: [], nextCursor: null }, 'No finished rides.'],
])('says when %s is empty', async (name, url, body, text) => {
  on(`GET ${url}`, json(body));
  renderAt(path);
  await screen.findByText(text);

  expect(section(name).getByRole('status').textContent).toBe(text);
  expect(section(name).queryByRole('table')).toBeNull();
});

test('lists the verification attempts', async () => {
  const waiting = { ...attempt, id: rideId, status: 'submitted' as const, refusalReason: null, decidedAt: null, provider: 'didit' as const };
  on(`GET ${historyApi}`, json({ items: [attempt, waiting], nextCursor: null }));
  renderAt(path);
  await loaded();

  const table = section('Verification history');
  expect(table.getAllByRole('columnheader').map((th) => th.textContent)).toEqual(
    ['Started', 'Status', 'Check type', 'Reason shown to the driver', 'Decided at'],
  );
  expect(rowText(table)).toEqual([
    `${shownDate}RefusedStaff reviewSelfie video is unclear${shownDate}`,
    `${shownDate}Waiting for reviewDiditNoneNone`,
  ]);
  expect(table.queryByRole('link')).toBeNull();
});

test('links each attempt to the application with drivers.verify', async () => {
  renderAt(path, ['drivers.view', 'drivers.verify']);

  const link = await screen.findByRole('link', { name: shownDate });
  expect(link.getAttribute('href')).toBe(`/driver-verifications/${attemptId}`);
});

test('appends the next page, and a failed one keeps the rows and retries the same cursor', async () => {
  on(`GET ${ridesApi}`, json({ ...rides, nextCursor: 'a_-b' }));
  on(`GET ${ridesApi}?cursor=a_-b`, fail(500), json({ ...rides, items: [ride(otherRideId)] }));
  renderAt(path);
  await loaded();

  fireEvent.click(await section('Rides').findByRole('button', { name: 'Load more rides' }));
  expect((await section('Rides').findByRole('alert')).textContent).toBe(copy.generic);
  expect(section('Rides').getByText(rideId)).toBeDefined();
  expect(section('Rides').queryByRole('button', { name: 'Load more rides' })).toBeNull();

  fireEvent.click(section('Rides').getByRole('button', { name: 'Try again: rides' }));
  await section('Rides').findByText(otherRideId);
  expect(section('Rides').getByText(rideId)).toBeDefined();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(section('Rides').queryByRole('button', { name: 'Load more rides' })).toBeNull();
  expect(requested().filter((url) => url.startsWith(ridesApi))).toEqual([ridesApi, `${ridesApi}?cursor=a_-b`, `${ridesApi}?cursor=a_-b`]);
});

test('after a failed refetch the retry reads the list again, not a next page', async () => {
  on(`GET ${ridesApi}`, json(rides), fail(500), json({ ...rides, items: [ride(otherRideId)] }));
  const { client } = renderAt(path);
  await loaded();
  await refetch(client);

  fireEvent.click(await section('Rides').findByRole('button', { name: 'Try again: rides' }));

  await section('Rides').findByText(otherRideId);
});

test('a refused next page drops the loaded rows, and the retry starts from the first page', async () => {
  on(`GET ${ridesApi}`, json({ ...rides, nextCursor: 'a_-b' }), fail(500), json(rides));
  on(`GET ${ridesApi}?cursor=a_-b`, fail(403));
  renderAt(path);
  await loaded();
  const retry = () => fireEvent.click(section('Rides').getByRole('button', { name: 'Try again: rides' }));

  fireEvent.click(section('Rides').getByRole('button', { name: 'Load more rides' }));
  await waitFor(() => expect(section('Rides').getByRole('alert').textContent).toBe(copy.forbidden));
  expect(section('Rides').queryByText(rideId)).toBeNull();
  expect(section('Rides').queryByRole('table')).toBeNull();

  retry();
  await waitFor(() => expect(section('Rides').getByRole('alert').textContent).toBe(copy.generic));
  expect(section('Rides').queryByText(rideId)).toBeNull();

  retry();
  await section('Rides').findByText(rideId);
  expect(requested().filter((url) => url.startsWith(ridesApi))).toEqual(
    [ridesApi, `${ridesApi}?cursor=a_-b`, ridesApi, ridesApi],
  );
});

test.each([
  ['Verification history', historyApi, history, 'Load more verification history'],
  ['Ratings', ratingsApi, ratings, 'Load more ratings'],
] as const)('%s pages with its cursor', async (name, url, body, button) => {
  on(`GET ${url}`, json({ ...body, nextCursor: 'next' }));
  on(`GET ${url}?cursor=next`, json(body));
  renderAt(path);
  await loaded();

  fireEvent.click(await section(name).findByRole('button', { name: button }));

  await waitFor(() => expect(rowText(section(name))).toHaveLength(2));
});

const current = { ...ride(otherRideId, 1234, 'USD'), status: 'in_progress' as const };

test('shows the current ride above the finished ones, with each currency as integers', async () => {
  on(`GET ${ridesApi}`, json({ current, items: [ride(rideId), ride(thirdRideId, 5, 'USD'), ride(attemptId, 1234567)], nextCursor: null }));
  renderAt(path);
  await screen.findByText(otherRideId);

  const area = section('Rides');
  expect(area.getByRole('heading', { name: 'Current ride' })).toBeDefined();
  expect(value('Ride ID').textContent).toBe(otherRideId);
  expect(value('Fare').textContent).toBe('USD 12.34');
  expect(value('Booked at').textContent).toBe(shownDate);
  expect(area.getByText('In progress')).toBeDefined();
  expect(area.getByText('Some roles see only rides from the last 90 days.')).toBeDefined();
  expect(area.queryByText('No current ride.')).toBeNull();
  expect(rowText(area)).toEqual([
    `${rideId}CompletedMotoKHR 7,500${shownDate}`,
    `${thirdRideId}CompletedMotoUSD 0.05${shownDate}`,
    `${attemptId}CompletedMotoKHR 1,234,567${shownDate}`,
  ]);
});

test.each([
  ['there is none', { current: null, items: [ride(rideId)] }],
  ['it is already finished', { current, items: [ride(otherRideId)] }],
])('says no current ride when %s', async (_case, body) => {
  on(`GET ${ridesApi}`, json({ ...body, nextCursor: null }));
  renderAt(path);

  await screen.findByText('No current ride.');
  expect(main().queryByText('In progress')).toBeNull();
});

test.each([
  ['gone', null, 'No current ride.'],
  ['changed', { ...current, id: thirdRideId }, thirdRideId],
])('the last page has the say on the current ride: %s', async (_case, later, text) => {
  on(`GET ${ridesApi}`, json({ current, items: [ride(rideId)], nextCursor: 'next' }));
  on(`GET ${ridesApi}?cursor=next`, json({ current: later, items: [ride(attemptId)], nextCursor: null }));
  renderAt(path);
  await screen.findByText(otherRideId);

  fireEvent.click(section('Rides').getByRole('button', { name: 'Load more rides' }));

  await section('Rides').findByText(text);
  expect(main().queryByText(otherRideId)).toBeNull();
});

test.each([
  [-1500, 'Driver owes KHR 1,500'],
  [1500, 'Lern owes the driver KHR 1,500'],
  [0, 'Nothing owed'],
])('words a balance of %i', async (balanceMinor, text) => {
  on(`GET ${balanceApi}`, json({ balanceMinor, currency: 'KHR' }));
  renderAt(path);

  await screen.findByText(text);
});

test('shows the rating average, the count and an isolated comment', async () => {
  on(`GET ${ratingsApi}`, json({ ...ratings, items: [...ratings.items, { stars: 5, comment: null, createdAt: date }] }));
  renderAt(path);
  await loaded();

  const area = section('Ratings');
  await area.findByText('Average 4.50 of 5 from 2 ratings.');
  expect(rowText(area)).toEqual([`4 of 5Kind \u202edriver${shownDate}`, `5 of 5None${shownDate}`]);
  expect(area.getByText('Kind \u202edriver').tagName).toBe('BDI');
});

test('says when there are no ratings', async () => {
  on(`GET ${ratingsApi}`, json({ count: 0, average: null, items: [], nextCursor: null }));
  renderAt(path);

  await screen.findByText('No ratings yet.');
  expect(section('Ratings').queryByRole('table')).toBeNull();
});

test.each([detailApi, balanceApi])('an invalid body from %s shows the generic error', async (url) => {
  on(`GET ${url}`, json({ surprise: true }));
  renderAt(path);

  expect((await screen.findByRole('alert')).textContent).toBe(copy.generic);
});

test('sign-out leaves no driver data in the cache', async () => {
  on('POST /admin/auth/logout', fail(204));
  on('GET /admin/auth/me', fail(401));
  const { client } = renderAt(path);
  await loaded();
  expect(client.getQueryCache().findAll({ queryKey: ['drivers'] })).toHaveLength(5);

  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));

  await screen.findByRole('heading', { name: 'Sign in' });
  expect(client.getQueryCache().findAll({ queryKey: ['drivers'] })).toEqual([]);
});

test('a 401 on a section goes to sign-in and leaves nothing in the cache', async () => {
  on(`GET ${balanceApi}`, fail(401));
  const { client } = renderAt(path);

  await screen.findByRole('heading', { name: 'Sign in' });
  expect(client.getQueryCache().findAll({ queryKey: ['drivers'] })).toEqual([]);
});
