import type { AdminPermission, AdminRideDetail, AdminRideDispute, AdminRideDisputesPage, StaffMeResponse } from '@lern/contracts';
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
const disputeId = '1a2b3c4d-1111-4222-8333-444444444444';
const createdId = '2b3c4d5e-2222-4222-8333-444444444444';

const openDispute: AdminRideDispute = {
  id: disputeId,
  rideId,
  rideStatus: 'in_progress',
  description: 'Trip ended before drop-off.',
  openedByName: 'Sokha',
  createdAt: date,
  resolvedAt: null,
  resolvedByName: null,
  resolutionReason: null,
};
const createdDispute: AdminRideDispute = {
  ...openDispute,
  id: createdId,
  description: 'Rider was charged twice',
};
const disputesPage = (items: AdminRideDispute[]): AdminRideDisputesPage => ({ items, nextCursor: null });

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
const otherRideDetail: AdminRideDetail = { ...rideDetail, id: otherRideId };

const queuePath = '/ride-disputes';
const openQueueApi = '/admin/ride-disputes?status=open';
const createApi = '/admin/ride-disputes';
const ridePath = `/rides/${rideId}`;
const otherRidePath = `/rides/${otherRideId}`;
const rideApi = `/admin/rides/${rideId}`;
const otherRideApi = `/admin/rides/${otherRideId}`;
const queueKey = ['ride-disputes', 'list', 'open', undefined] as const;

const all: AdminPermission[] = ['rides.view', 'disputes.view', 'disputes.resolve'];
const viewOnly: AdminPermission[] = ['rides.view', 'disputes.view'];

const opening = {
  title: 'Open a dispute',
  open: 'Open a dispute',
  question: 'Open a dispute for this ride?',
  consequence: 'Staff who can view disputes will see this text. The ride, the fare and the driver do not change, and nobody is told.',
  description: 'Description (staff only; the rider and driver do not see it)',
  invalid: 'Enter a description of up to 1,000 characters.',
  confirm: 'Confirm new dispute',
  opened: 'Dispute opened.',
  check: 'Check the disputes for this ride',
  forbidden: 'You are no longer permitted to open disputes.',
  unknown: 'No answer arrived for a dispute you sent, so it may or may not have been opened. Check the disputes for this ride before you send another. Sending the same description again from this page is safe; a changed description opens a separate dispute.',
  refused: strings['ride-flags'].resolution.errors.refused,
};

type Reply = () => Response | Promise<Response>;
const replies = new Map<string, Reply[]>();
const fetchMock = vi.fn<typeof fetch>();

function on(key: string, ...queue: Reply[]) {
  replies.set(key, queue);
}
const json = (body: unknown, status = 200) => () => Response.json(body, { status });
const fail = (status: number) => () => new Response(null, { status });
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
  on(`GET ${rideApi}`, json(rideDetail));
  on(`GET ${otherRideApi}`, json(otherRideDetail));
  on(`GET ${openQueueApi}`, json(disputesPage([])));
  on('POST /admin/auth/logout', fail(204));
  on('GET /admin/auth/me', fail(401));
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
const value = (term: string, area = main()) => area.getByText(term, { selector: 'dt' }).nextElementSibling!;
const region = () => within(main().getByRole('region', { name: opening.title }));
const findRegion = () => main().queryByRole('region', { name: opening.title });
const heading = () => main().getByRole('heading', { level: 2, name: opening.title });
const statusLine = () => region().getByRole('status').textContent;
const openButton = () => region().getByRole<HTMLButtonElement>('button', { name: opening.open });
const field = () => region().getByRole<HTMLTextAreaElement>('textbox', { name: opening.description });
const confirmButton = () => region().getByRole<HTMLButtonElement>('button', { name: opening.confirm });
const cancelButton = () => region().getByRole<HTMLButtonElement>('button', { name: strings.accountActions.cancel });
const alerts = () => region().queryAllByRole('alert').map((node) => node.textContent);
const tick = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }));
const go = (router: Page['router'], to: string) => act(() => router.navigate(to));
const refetch = (client: QueryClient, queryKey: readonly string[]) => act(() => client.refetchQueries({ queryKey, type: 'active' }));
const stored = (storage: Storage) => Array.from({ length: storage.length }, (_, index) => {
  const key = storage.key(index)!;
  return `${key}=${storage.getItem(key)}`;
}).join('\n');

async function loadedRide(id = rideId) {
  await waitFor(() => expect(value(strings.drivers.rideId).textContent).toBe(id));
}
async function openStep() {
  fireEvent.click(openButton());
  await region().findByRole('textbox', { name: opening.description });
}
function send(text: string) {
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.click(confirmButton());
}

// Permissions

test.each([
  ['rides.view', ['disputes.view', 'disputes.resolve'] as AdminPermission[], true],
  ['disputes.view', ['rides.view', 'disputes.resolve'] as AdminPermission[], false],
  ['disputes.resolve', ['rides.view', 'disputes.view'] as AdminPermission[], false],
])('hides the open-dispute section and button when %s is missing', async (_missing, permissions, routeRefused) => {
  renderAt(ridePath, permissions);
  if (routeRefused) {
    expect(await screen.findByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  } else {
    await loadedRide();
  }
  expect(findRegion()).toBeNull();
  expect(screen.queryByRole('button', { name: opening.open })).toBeNull();
  await tick();
  expect(posts(createApi)).toEqual([]);
});

test('shows the open-dispute section right after the disputes link with all three permissions', async () => {
  renderAt(ridePath);
  await loadedRide();
  const link = main().getByRole('link', { name: strings['ride-disputes'].ridePageLink });
  const section = main().getByRole('region', { name: opening.title });
  expect(link.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(heading().getAttribute('tabindex')).toBe('-1');
  expect(statusLine()).toBe('');
  expect(openButton().disabled).toBe(false);
});

// Send

test('sends a trimmed description with a UUID key and CSRF header, locks while held, then shows the parsed answer and invalidates the disputes list', async () => {
  const answer = held();
  on(`POST ${createApi}`, answer.reply);
  on(`GET ${openQueueApi}`, json(disputesPage([openDispute])), json(disputesPage([openDispute, createdDispute])));
  const { client, router } = renderAt(queuePath);
  await waitFor(() => expect(main().getByRole('status').textContent).toBe(strings['ride-disputes'].count(1)));

  await go(router, ridePath);
  await loadedRide();
  await openStep();
  expect(region().getByRole('heading', { level: 3, name: opening.question })).toBeDefined();
  expect(region().getByText(opening.consequence)).toBeDefined();
  fireEvent.change(field(), { target: { value: '  Rider was charged twice  ' } });
  fireEvent.click(confirmButton());

  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  expect(posts(createApi)).toEqual([{
    url: createApi,
    body: { rideId, description: 'Rider was charged twice' },
    key: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
    csrf: 'staff-csrf-token',
  }]);
  await waitFor(() => expect(statusLine()).toBe(strings.accountActions.working));
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(field().readOnly).toBe(true);
  expect(confirmButton().disabled).toBe(true);
  expect(cancelButton().disabled).toBe(true);
  expect(document.activeElement).toBe(heading());

  await answer.resolve(json(createdDispute));
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  const link = region().getByRole('link', { name: strings['ride-disputes'].disputeLabel(createdId) });
  expect(link.getAttribute('href')).toBe(`/ride-disputes/${createdId}`);
  expect(document.activeElement).toBe(heading());
  expect(region().queryByRole('textbox')).toBeNull();
  expect(region().queryByRole('alert')).toBeNull();
  expect(openButton().disabled).toBe(false);
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [], openedId: createdId });
  await waitFor(() => expect(client.getQueryState(queueKey)?.isInvalidated).toBe(true));

  await go(router, queuePath);
  await waitFor(() => expect(main().getByRole('status').textContent).toBe(strings['ride-disputes'].count(2)));
  expect(reads(openQueueApi)).toBe(2);
  expect(main().getByRole('table').textContent).toContain(strings['ride-disputes'].disputeLabel(createdId));
  expect(posts(createApi)).toHaveLength(1);
});

test.each([
  ['empty', ''],
  ['blanks only', '   \n\t  '],
  ['1001 characters', 'x'.repeat(1001)],
])('rejects %s with an inline alert, focus on the field and nothing sent', async (_case, text) => {
  const { client } = renderAt(ridePath);
  await loadedRide();
  await openStep();
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.click(confirmButton());
  await tick();

  const alert = region().getByRole('alert');
  expect(alert.textContent).toBe(opening.invalid);
  expect(field().getAttribute('aria-invalid')).toBe('true');
  expect(field().getAttribute('aria-describedby')).toBe(alert.id);
  expect(alert.id).toBeTruthy();
  expect(document.activeElement).toBe(field());
  await tick();
  expect(posts(createApi)).toEqual([]);
  expect(alerts()).toEqual([opening.invalid]);
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toBeUndefined();
});

test('accepts a 1000 character description', async () => {
  on(`POST ${createApi}`, json(createdDispute));
  renderAt(ridePath);
  await loadedRide();
  await openStep();
  const text = 'y'.repeat(1000);
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  expect((posts(createApi)[0].body as { description: string }).description).toBe(text);
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
});

test('a double submit in the same tick sends once', async () => {
  const answer = held();
  on(`POST ${createApi}`, answer.reply);
  renderAt(ridePath);
  await loadedRide();
  await openStep();
  fireEvent.change(field(), { target: { value: 'Once only' } });
  const button = confirmButton();
  act(() => {
    button.click();
    button.click();
  });
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await tick();
  expect(posts(createApi)).toHaveLength(1);
  await answer.resolve(json(createdDispute));
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  expect(posts(createApi)).toHaveLength(1);
});

test('leaving and coming back while held sends no second one and then shows the opened dispute', async () => {
  const answer = held();
  on(`POST ${createApi}`, answer.reply);
  const { router } = renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('Held text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));

  await go(router, queuePath);
  await waitFor(() => expect(main().getByRole('heading', { level: 1, name: strings['ride-disputes'].title })).toBeDefined());
  await go(router, ridePath);
  await loadedRide();
  await waitFor(() => expect(statusLine()).toBe(strings.accountActions.working));
  expect(region().queryByRole('textbox')).toBeNull();
  expect(openButton().disabled).toBe(true);
  fireEvent.click(openButton());
  await tick();
  expect(region().queryByRole('textbox')).toBeNull();
  expect(posts(createApi)).toHaveLength(1);

  await answer.resolve(json(createdDispute));
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  const link = region().getByRole('link', { name: strings['ride-disputes'].disputeLabel(createdId) });
  expect(link.getAttribute('href')).toBe(`/ride-disputes/${createdId}`);
  expect(posts(createApi)).toHaveLength(1);
});

test('leaving and coming back while held shows the unknown warning when the answer is lost', async () => {
  const answer = held();
  on(`POST ${createApi}`, answer.reply);
  const { router } = renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('Held lost');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));

  await go(router, queuePath);
  await go(router, ridePath);
  await loadedRide();
  await waitFor(() => expect(statusLine()).toBe(strings.accountActions.working));
  expect(alerts()).toEqual([]);

  await answer.resolve(fail(500));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  expect(statusLine()).toBe('');
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(posts(createApi)).toHaveLength(1);
  expect(region().getByRole('link', { name: opening.check }).getAttribute('href')).toBe(`/ride-disputes?status=all&rideId=${rideId}`);
});

// Lost answers

test.each([
  ['rejected fetch', offline],
  ['500', fail(500)],
  ['unreadable 201', () => Response.json({ surprise: true }, { status: 201 })],
  ['409', fail(409)],
  ['409 conflict', () => Response.json({ code: 'IDEMPOTENCY_OUTCOME_UNRESOLVED' }, { status: 409 })],
])('a lost answer (%s) keeps the step with the text and shows the unknown warning', async (_case, reply) => {
  on(`POST ${createApi}`, reply);
  const { client } = renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('  Unclear description  ');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));

  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  expect(statusLine()).toBe('');
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(field().value).toBe('  Unclear description  ');
  expect(confirmButton().disabled).toBe(false);
  const check = region().getByRole('link', { name: opening.check });
  expect(check.getAttribute('href')).toBe(`/ride-disputes?status=all&rideId=${rideId}`);
  const cached = client.getQueryData<{ sends: { key: string; description: string }[] }>(['ride-dispute-sends', rideId]);
  expect(cached?.sends).toEqual([{ key: posts(createApi)[0].key, description: 'Unclear description' }]);
});

test('a lost answer invalidates a cached disputes list', async () => {
  on(`POST ${createApi}`, fail(500));
  on(`GET ${openQueueApi}`, json(disputesPage([openDispute])), json(disputesPage([createdDispute])));
  const { client, router } = renderAt(queuePath);
  await waitFor(() => expect(main().getByRole('status').textContent).toBe(strings['ride-disputes'].count(1)));
  await go(router, ridePath);
  await loadedRide();
  await openStep();
  send('Lost text');
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  await waitFor(() => expect(client.getQueryState(queueKey)?.isInvalidated).toBe(true));
  await go(router, queuePath);
  await waitFor(() => expect(main().getByRole('status').textContent).toBe(strings['ride-disputes'].count(1)));
  expect(reads(openQueueApi)).toBe(2);
});

test('the same description after trimming reuses its key and a changed description gets a new one', async () => {
  on(`POST ${createApi}`, fail(500));
  renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('  first  ');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  send('first');
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  send('second');
  await waitFor(() => expect(posts(createApi)).toHaveLength(3));
  const sent = posts(createApi);
  expect(sent[0].key).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
  expect(sent[1].key).toBe(sent[0].key);
  expect(sent[2].key).not.toBe(sent[1].key);
  expect(sent.map((post) => (post.body as { description: string }).description)).toEqual(['first', 'first', 'second']);
});

test('A lost, B lost, A again reuses A key', async () => {
  on(`POST ${createApi}`, fail(500));
  renderAt(ridePath);
  await loadedRide();
  await openStep();
  for (const [index, text] of ['A text', 'B text', 'A text'].entries()) {
    send(text);
    await waitFor(() => expect(posts(createApi)).toHaveLength(index + 1));
    await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  }
  const keys = posts(createApi).map((post) => post.key);
  expect(keys[1]).not.toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
  expect(posts(createApi).map((post) => (post.body as { description: string }).description)).toEqual(['A text', 'B text', 'A text']);
});

test('A lost then B opened shows only B success; opening again keeps A text, warning and key', async () => {
  on(`POST ${createApi}`, fail(500), json(createdDispute));
  renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('A text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  send('B text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  expect(region().getByRole('link', { name: strings['ride-disputes'].disputeLabel(createdId) }).getAttribute('href')).toBe(`/ride-disputes/${createdId}`);
  expect(region().queryByRole('alert')).toBeNull();
  expect(region().queryByRole('textbox')).toBeNull();

  fireEvent.click(openButton());
  await region().findByRole('textbox', { name: opening.description });
  expect(field().value).toBe('A text');
  expect(alerts()).toEqual([opening.unknown]);
  expect(region().getByRole('link', { name: opening.check }).getAttribute('href')).toBe(`/ride-disputes?status=all&rideId=${rideId}`);
  expect(region().queryByText(opening.opened)).toBeNull();

  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(3));
  expect(posts(createApi)[2].key).toBe(posts(createApi)[0].key);
  expect((posts(createApi)[2].body as { description: string }).description).toBe('A text');
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
});

test('a lost send survives leaving the page and Cancel and reuses its key', async () => {
  on(`POST ${createApi}`, fail(500), json(createdDispute));
  const { client, router } = renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('Lost text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  const firstKey = posts(createApi)[0].key;
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  await go(router, queuePath);
  await waitFor(() => expect(main().getByRole('heading', { level: 1, name: strings['ride-disputes'].title })).toBeDefined());
  await go(router, ridePath);
  await loadedRide();
  expect(alerts()).toEqual([opening.unknown]);
  expect(region().queryByRole('textbox')).toBeNull();
  expect(region().getByRole('link', { name: opening.check }).getAttribute('href')).toBe(`/ride-disputes?status=all&rideId=${rideId}`);

  await openStep();
  expect(field().value).toBe('Lost text');
  fireEvent.change(field(), { target: { value: 'Draft to discard' } });
  fireEvent.click(cancelButton());
  expect(region().queryByRole('textbox')).toBeNull();
  expect(document.activeElement).toBe(heading());
  expect(alerts()).toEqual([opening.unknown]);
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [{ key: firstKey, description: 'Lost text' }] });

  await go(router, queuePath);
  await go(router, ridePath);
  await loadedRide();
  expect(alerts()).toEqual([opening.unknown]);
  await openStep();
  expect(field().value).toBe('Lost text');
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  expect(posts(createApi)[1].key).toBe(firstKey);
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
});

test('another ride page shows none of an unanswered send', async () => {
  on(`POST ${createApi}`, fail(500));
  const { client, router } = renderAt(ridePath);
  await loadedRide(rideId);
  await openStep();
  send('Secret first ride');
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  await go(router, otherRidePath);
  await loadedRide(otherRideId);
  expect(alerts()).toEqual([]);
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(region().queryByRole('textbox')).toBeNull();
  expect(client.getQueryData(['ride-dispute-sends', otherRideId])).toBeUndefined();
  await openStep();
  expect(field().value).toBe('');
  expect(region().queryByText(opening.check)).toBeNull();
});

test('after a success the same description gets a new key', async () => {
  on(`POST ${createApi}`, json(createdDispute));
  renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('Same again');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(statusLine()).toBe(opening.opened));

  fireEvent.click(openButton());
  await region().findByRole('textbox', { name: opening.description });
  expect(field().value).toBe('');
  fireEvent.change(field(), { target: { value: 'Same again' } });
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  expect(posts(createApi)[1].key).not.toBe(posts(createApi)[0].key);
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
});

test('a refused first send shows the refused alert with no warning and the next same text gets a new key', async () => {
  on(`POST ${createApi}`, fail(400), json(createdDispute));
  const { client } = renderAt(ridePath);
  await loadedRide();
  await openStep();
  send('Refused text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.refused]));
  expect(statusLine()).toBe('');
  expect(region().queryByText(opening.unknown)).toBeNull();
  expect(field().value).toBe('Refused text');
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [] });

  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  expect(posts(createApi)[1].key).not.toBe(posts(createApi)[0].key);
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  expect(alerts()).toEqual([]);
});

test('a lost send whose retry is refused with 403 keeps its key for when permission returns', async () => {
  on(`POST ${createApi}`, fail(500), fail(403), json(createdDispute));
  on('GET /admin/auth/me', json(me(viewOnly)), json(me(all)));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Same text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  const firstKey = posts(createApi)[0].key;
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  expect(posts(createApi)[1].key).toBe(firstKey);
  await waitFor(() => expect(alerts()).toContain(opening.forbidden));
  await waitFor(() => expect(reads('/admin/auth/me')).toBe(1));
  await waitFor(() => expect(region().queryByRole('textbox')).toBeNull());
  expect(region().queryByRole('button', { name: opening.open })).toBeNull();
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [{ key: firstKey, description: 'Same text' }] });

  await refetch(client, meKey);
  await waitFor(() => expect(openButton()).toBeDefined());
  fireEvent.click(openButton());
  await region().findByRole('textbox', { name: opening.description });
  expect(alerts()).toEqual([opening.unknown]);
  expect(field().value).toBe('Same text');
  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(3));
  expect(posts(createApi)[2].key).toBe(firstKey);
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  expect(reads('/admin/auth/me')).toBe(2);
});

// Permission changes

test('a 403 on the write asks /me again and shows the forbidden alert without step, warning or success', async () => {
  on(`POST ${createApi}`, fail(403));
  on('GET /admin/auth/me', json(me(viewOnly)));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Private text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));

  await waitFor(() => expect(alerts()).toContain(opening.forbidden));
  await waitFor(() => expect(reads('/admin/auth/me')).toBe(1));
  await waitFor(() => expect(region().queryByRole('textbox')).toBeNull());
  expect(region().queryByRole('button', { name: opening.open })).toBeNull();
  expect(region().queryByText(opening.unknown)).toBeNull();
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(document.activeElement).toBe(heading());
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [] });
  expect(findRegion()).not.toBeNull();
});

test('permission lost by a /me answer without a click closes the step onto the h2, and permission back shows the button with no old text', async () => {
  on('GET /admin/auth/me', json(me(viewOnly)), json(me(all)));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  fireEvent.change(field(), { target: { value: 'Draft text' } });
  expect(document.activeElement).toBe(region().getByRole('heading', { level: 3, name: opening.question }));

  await refetch(client, meKey);
  await waitFor(() => expect(alerts()).toEqual([opening.forbidden]));
  expect(region().queryByRole('textbox')).toBeNull();
  expect(region().queryByRole('button')).toBeNull();
  expect(document.activeElement).toBe(heading());
  await tick();
  expect(posts(createApi)).toEqual([]);

  await refetch(client, meKey);
  await waitFor(() => expect(openButton()).toBeDefined());
  expect(region().queryByRole('textbox')).toBeNull();
  fireEvent.click(openButton());
  await region().findByRole('textbox', { name: opening.description });
  expect(field().value).toBe('');
  expect(alerts()).toEqual([]);
});

test('permission back with an unanswered send fills the step with its text', async () => {
  on(`POST ${createApi}`, fail(500));
  on('GET /admin/auth/me', json(me(viewOnly)), json(me(all)));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Kept text');
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  await refetch(client, meKey);
  await waitFor(() => expect(alerts()).toContain(opening.forbidden));
  await waitFor(() => expect(region().queryByRole('textbox')).toBeNull());
  expect(document.activeElement).toBe(heading());

  await refetch(client, meKey);
  await waitFor(() => expect(openButton()).toBeDefined());
  fireEvent.click(openButton());
  await region().findByRole('textbox', { name: opening.description });
  expect(field().value).toBe('Kept text');
  expect(alerts()).toEqual([opening.unknown]);
});

// Not found

test('a 404 on the write reads the ride again and, when that is 404 too, shows the page not-found alert with no section', async () => {
  on(`GET ${rideApi}`, json(rideDetail), fail(404));
  on(`POST ${createApi}`, fail(404));
  renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Vanished');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));

  await waitFor(() => expect(reads(rideApi)).toBe(2));
  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(strings.rides.notFound));
  expect(screen.queryByRole('region', { name: opening.title })).toBeNull();
  await tick();
  expect(posts(createApi)).toHaveLength(1);
});

// Sign-out and staff switch

test('sign-out with an unanswered send drops it and the next person sees nothing', async () => {
  on(`POST ${createApi}`, fail(500));
  const { client, router } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Private lost');
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toBeDefined();

  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
  await tick();
  expect(client.getQueryCache().findAll({ queryKey: ['ride-dispute-sends'] }).filter(({ state }) => state.data !== undefined)).toEqual([]);

  await act(() => setSession(client, me(all, otherStaffId)));
  await go(router, ridePath);
  await loadedRide();
  expect(alerts()).toEqual([]);
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(region().queryByText(opening.unknown)).toBeNull();
  await openStep();
  expect(field().value).toBe('');
  expect(region().queryByText(opening.check)).toBeNull();
});

test('a staff switch with an unanswered send drops it and the new person sees nothing', async () => {
  on(`POST ${createApi}`, fail(500));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Private lost');
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  await act(() => setSession(client, me(all, otherStaffId)));
  await waitFor(() => expect(reads(rideApi)).toBe(2));
  await loadedRide();
  expect(client.getQueryCache().findAll({ queryKey: ['ride-dispute-sends'] }).filter(({ state }) => state.data !== undefined)).toEqual([]);
  expect(alerts()).toEqual([]);
  expect(region().queryByText(opening.opened)).toBeNull();
  await openStep();
  expect(field().value).toBe('');
  expect(region().queryByText(opening.check)).toBeNull();
});

test('sign-out with a write still held ignores its late answer and the next person sees nothing', async () => {
  const answer = held();
  on(`POST ${createApi}`, answer.reply);
  const { client, router } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Held private');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(statusLine()).toBe(strings.accountActions.working));

  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
  await answer.resolve(json(createdDispute));
  await tick();
  expect(client.getQueryCache().findAll({ queryKey: ['ride-dispute-sends'] }).filter(({ state }) => state.data !== undefined)).toEqual([]);

  await act(() => setSession(client, me(all, otherStaffId)));
  await go(router, ridePath);
  await loadedRide();
  expect(alerts()).toEqual([]);
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(region().queryByText(opening.unknown)).toBeNull();
  await openStep();
  expect(field().value).toBe('');
});

test('a staff switch with a write still held ignores its late answer and the new person sees nothing', async () => {
  const answer = held();
  on(`POST ${createApi}`, answer.reply);
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Held private');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));

  await act(() => setSession(client, me(all, otherStaffId)));
  await waitFor(() => expect(reads(rideApi)).toBe(2));
  await loadedRide();
  await answer.resolve(json(createdDispute));
  await tick();
  expect(client.getQueryCache().findAll({ queryKey: ['ride-dispute-sends'] }).filter(({ state }) => state.data !== undefined)).toEqual([]);
  expect(alerts()).toEqual([]);
  expect(region().queryByText(opening.opened)).toBeNull();
  expect(region().queryByText(opening.unknown)).toBeNull();
  await openStep();
  expect(field().value).toBe('');
});

// Several sends, refusals and drafts

test('a send still held on one ride does not block or mark sending on another ride', async () => {
  const answer = held();
  const otherOpened = { ...createdDispute, rideId: otherRideId };
  on(`POST ${createApi}`, answer.reply, json(otherOpened));
  const { router } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('On ride A');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(statusLine()).toBe(strings.accountActions.working));

  await go(router, otherRidePath);
  await loadedRide(otherRideId);
  expect(statusLine()).toBe('');
  expect(region().queryByText(strings.accountActions.working)).toBeNull();
  expect(openButton().disabled).toBe(false);
  await openStep();
  send('On ride B');
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  expect(posts(createApi)[1].body).toEqual({ rideId: otherRideId, description: 'On ride B' });
  await waitFor(() => expect(statusLine()).toBe(opening.opened));

  await answer.resolve(json(createdDispute));
  await tick();
  expect(posts(createApi)).toHaveLength(2);
});

test('while the browser is offline a send goes out at once and a rejected fetch ends in the warning', async () => {
  on(`POST ${createApi}`, offline);
  renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  onlineManager.setOnline(false);
  send('Offline text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  expect(statusLine()).toBe('');
  expect(region().queryByText(opening.opened)).toBeNull();
});

test('the sends query keeps an infinite gcTime after a lost send and after leaving the page', async () => {
  on(`POST ${createApi}`, fail(500));
  const { client, router } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Keep me');
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  const sendsQuery = () => client.getQueryCache().find({ queryKey: ['ride-dispute-sends', rideId] });
  expect(sendsQuery()?.gcTime).toBe(Infinity);
  expect(sendsQuery()?.state.data).toBeDefined();

  await go(router, queuePath);
  await waitFor(() => expect(main().getByRole('heading', { level: 1, name: strings['ride-disputes'].title })).toBeDefined());
  expect(sendsQuery()?.gcTime).toBe(Infinity);
  expect(sendsQuery()?.state.data).toBeDefined();
});

test('A lost then B refused keeps A in the cache with its key and drops only B', async () => {
  on(`POST ${createApi}`, fail(500), fail(400));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('A text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  const keyA = posts(createApi)[0].key;
  send('B text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  await waitFor(() => expect(alerts()).toContain(opening.refused));
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [{ key: keyA, description: 'A text' }] });
  expect(alerts()).toContain(opening.unknown);
  expect(field().value).toBe('B text');
});

test('403 on the write while /me still grants everything shows the forbidden alert and keeps the step and text', async () => {
  on(`POST ${createApi}`, fail(403));
  on('GET /admin/auth/me', json(me(all)));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Stay in step');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.forbidden]));
  await waitFor(() => expect(reads('/admin/auth/me')).toBe(1));
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
  expect(field().value).toBe('Stay in step');
  expect(region().queryByText(opening.unknown)).toBeNull();
  expect(statusLine()).toBe('');
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [] });
});

test('404 on the write while the ride can still be read shows the not-found alert, keeps the step and text and remembers nothing', async () => {
  on(`POST ${createApi}`, fail(404));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Missing text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([strings.rides.notFound]));
  await waitFor(() => expect(reads(rideApi)).toBe(2));
  expect(field().value).toBe('Missing text');
  expect(region().queryByText(opening.unknown)).toBeNull();
  expect(client.getQueryData(['ride-dispute-sends', rideId])).toEqual({ sends: [] });
});

test('permission lost by /me while the send is held still shows the opened dispute and link with no button', async () => {
  const answer = held();
  on(`POST ${createApi}`, answer.reply);
  on('GET /admin/auth/me', json(me(viewOnly)));
  const { client } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Held then opened');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await refetch(client, meKey);
  await waitFor(() => expect(alerts()).toContain(opening.forbidden));
  await waitFor(() => expect(region().queryByRole('textbox')).toBeNull());

  await answer.resolve(json(createdDispute));
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  const link = region().getByRole('link', { name: strings['ride-disputes'].disputeLabel(createdId) });
  expect(link.getAttribute('href')).toBe(`/ride-disputes/${createdId}`);
  expect(region().queryByRole('button')).toBeNull();
  expect(region().queryByRole('textbox')).toBeNull();
  expect(alerts()).toEqual([]);
});

test('after A and B both lost and Cancel, opening again fills the field with B', async () => {
  on(`POST ${createApi}`, fail(500));
  renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('A text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));
  send('B text');
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  await waitFor(() => expect(alerts()).toEqual([opening.unknown]));

  fireEvent.click(cancelButton());
  expect(region().queryByRole('textbox')).toBeNull();
  await openStep();
  expect(field().value).toBe('B text');
});

test('a blank submit then Cancel then opening again shows no inline alert', async () => {
  renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(region().getByRole('alert').textContent).toBe(opening.invalid));
  expect(field().getAttribute('aria-invalid')).toBe('true');

  fireEvent.click(cancelButton());
  expect(region().queryByRole('textbox')).toBeNull();
  await openStep();
  expect(region().queryByText(opening.invalid)).toBeNull();
  expect(field().getAttribute('aria-invalid')).toBe('false');
});

test('a refused send then the same text sent again and held clears the old alert while Working shows', async () => {
  const answer = held();
  on(`POST ${createApi}`, fail(400), answer.reply);
  renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  send('Try again');
  await waitFor(() => expect(posts(createApi)).toHaveLength(1));
  await waitFor(() => expect(alerts()).toEqual([opening.refused]));
  await waitFor(() => expect(confirmButton().disabled).toBe(false));

  fireEvent.click(confirmButton());
  await waitFor(() => expect(posts(createApi)).toHaveLength(2));
  await waitFor(() => expect(statusLine()).toBe(strings.accountActions.working));
  expect(alerts()).toEqual([]);
  expect(region().queryByText(opening.refused)).toBeNull();
  expect(field().readOnly).toBe(true);

  await answer.resolve(json(createdDispute));
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
});

// Privacy

test('the description stays out of the URL, router state, title and web storage, and leaves the caches after success and leaving', async () => {
  const description = 'Private dispute 9f3a';
  on(`POST ${createApi}`, json(createdDispute));
  const { client, router } = renderAt(ridePath, all);
  await loadedRide();
  await openStep();
  fireEvent.change(field(), { target: { value: description } });

  const checkClean = () => {
    const location = router.state.location;
    const places = [
      location.pathname + location.search + location.hash,
      JSON.stringify(router.state),
      document.title,
      stored(localStorage),
      stored(sessionStorage),
    ];
    for (const place of places) expect(place).not.toContain(description);
  };
  checkClean();

  fireEvent.click(confirmButton());
  await waitFor(() => expect(statusLine()).toBe(opening.opened));
  checkClean();
  const sends = () => JSON.stringify(client.getQueryCache().findAll({ queryKey: ['ride-dispute-sends'] }).map(({ state }) => state.data));
  expect(sends()).not.toContain(description);

  await go(router, queuePath);
  await waitFor(() => expect(main().getByRole('heading', { level: 1, name: strings['ride-disputes'].title })).toBeDefined());
  await waitFor(() => expect(JSON.stringify(client.getMutationCache().getAll().map(({ state }) => [state.variables, state.data]))).not.toContain(description));
  expect(sends()).not.toContain(description);
  checkClean();
});

test('the ride page asks for no disputes list by itself', async () => {
  renderAt(ridePath);
  await loadedRide();
  await tick();
  expect(requested().filter((url) => url.startsWith('/admin/ride-disputes'))).toEqual([]);
});
