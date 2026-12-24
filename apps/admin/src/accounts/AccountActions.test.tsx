import type { AdminDriverDetail, AdminDriverRidesPage, AdminPermission } from '@lern/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { ApiError, meKey, request, setSession } from '../auth/api';
import { strings } from '../strings/strings';

const driverId = '123e4567-e89b-42d3-a456-42661417400c';
const rideId = '123e4567-e89b-42d3-a456-426614174011';
const date = '2026-12-09T08:00:00.000Z';

const driver: AdminDriverDetail = {
  userId: driverId, vehicleType: 'moto', plate: 'PP 1A-2345', verification: 'verified', availability: 'offline', appliedAt: date,
};
const ride: AdminDriverRidesPage['items'][number] = {
  id: rideId, status: 'completed', vehicleType: 'moto', fare: { amountMinor: 7500, currency: 'KHR' }, createdAt: date,
};
const noRides: AdminDriverRidesPage = { current: null, items: [], nextCursor: null };

const detailApi = `/admin/drivers/${driverId}`;
const ridesApi = `${detailApi}/rides`;
const posts = {
  suspend: `${detailApi}/suspend`,
  unsuspend: `${detailApi}/unsuspend`,
  ban: `${detailApi}/ban`,
  forceLogout: `/admin/users/${driverId}/force-logout`,
};
type Action = keyof typeof posts;

const actionPermissions: AdminPermission[] = ['drivers.suspend', 'drivers.unsuspend', 'drivers.ban', 'users.force_logout'];
const all: AdminPermission[] = ['drivers.view', 'rides.view', ...actionPermissions];
const copy = strings.accountActions;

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
const done: Record<Action, Reply> = {
  suspend: json({ verification: 'suspended', availability: 'offline' }),
  unsuspend: json({ verification: 'verified', availability: 'offline' }),
  ban: json({ verification: 'banned', availability: 'offline' }),
  forceLogout: fail(204),
};
function held() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((settle) => { resolve = settle; });
  return { reply: () => promise, resolve: (reply: Reply) => act(async () => resolve(await reply())) };
}

beforeEach(() => {
  replies.clear();
  on(`GET ${detailApi}`, json(driver));
  on(`GET ${detailApi}/verifications`, json({ items: [], nextCursor: null }));
  on(`GET ${ridesApi}`, json(noRides));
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

const me = (permissions: AdminPermission[]) => ({
  staff: {
    id: '123e4567-e89b-42d3-a456-426614174000', permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false,
  },
  csrfToken: 'staff-csrf-token',
});

function renderPage(permissions: AdminPermission[] = all, at = `/drivers/${driverId}`) {
  const client = new QueryClient();
  client.setQueryData(meKey, me(permissions));
  const router = createMemoryRouter(routes, { initialEntries: [at] });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return { client, router };
}

const main = () => within(screen.getByRole('main'));
const panel = () => within(main().getByRole('region', { name: copy.title }));
const button = (name: string) => main().getByRole<HTMLButtonElement>('button', { name });
const query = (name: string) => main().queryByRole('button', { name });
const field = () => main().getByRole<HTMLTextAreaElement>('textbox', { name: /^Reason/ });
const sectionHeading = () => main().getByRole('heading', { level: 2, name: copy.title });
const statusLines = () => panel().getAllByRole('status').map((node) => node.textContent);
const reads = (url: string) => fetchMock.mock.calls.filter(([to, init]) => to === url && init?.method === 'GET').length;
const sent = () => fetchMock.mock.calls
  .filter(([, init]) => init?.method === 'POST')
  .map(([url, init]) => ({
    url: url as string,
    body: JSON.parse(init!.body as string) as unknown,
    key: new Headers(init!.headers).get('Idempotency-Key')!,
    csrf: new Headers(init!.headers).get('X-CSRF-Token'),
  }));
const refetch = (client: QueryClient) => act(() => client.refetchQueries({ queryKey: ['drivers'], type: 'active' }));
const value = (term: string) => main().getByText(term, { selector: 'dt' }).nextElementSibling!.textContent;
const confirmButton = (action: Action) => button(copy.confirm[action]);
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const ready = (action: Action) => waitFor(() => expect(confirmButton(action).getAttribute('aria-disabled')).toBe('false'));

async function loaded() {
  await screen.findByText('PP 1A-2345');
  await waitFor(() => expect(screen.getByRole('main').textContent).not.toContain('Loading'));
}

async function openStep(action: Action) {
  fireEvent.click(await screen.findByRole('button', { name: copy.open[action] }));
  await ready(action);
}

function confirm(action: Action, reason = 'Fraud report') {
  type(reason);
  fireEvent.click(confirmButton(action));
}

// A write asks the network a few microtasks after the click
const nothingSent = async () => {
  await act(() => new Promise((resolve) => { setTimeout(resolve, 0); }));
  expect(sent()).toEqual([]);
};

const shownActions = () => (Object.keys(posts) as Action[]).filter((action) => query(copy.open[action]));

const states = ['pending', 'verified', 'suspended', 'banned'] as const;
const allowedIn: Record<(typeof states)[number], Action[]> = {
  pending: ['ban', 'forceLogout'],
  verified: ['suspend', 'ban', 'forceLogout'],
  suspended: ['unsuspend', 'ban', 'forceLogout'],
  banned: ['forceLogout'],
};
const needs: Record<Action, AdminPermission> = {
  suspend: 'drivers.suspend', unsuspend: 'drivers.unsuspend', ban: 'drivers.ban', forceLogout: 'users.force_logout',
};

test.each(states)('offers what every permission allows on a %s driver', async (verification) => {
  on(`GET ${detailApi}`, json({ ...driver, verification }));
  renderPage();
  await loaded();

  expect(shownActions()).toEqual(allowedIn[verification]);
});

test.each(states.flatMap((verification) => (Object.keys(posts) as Action[]).map((action) => [needs[action], verification, action] as const)))(
  'with only %s on a %s driver offers only that action when the state allows it',
  async (permission, verification, action) => {
    on(`GET ${detailApi}`, json({ ...driver, verification }));
    renderPage(['drivers.view', permission]);
    await loaded();

    const expected = allowedIn[verification].includes(action);
    expect(shownActions()).toEqual(expected ? [action] : []);
    expect(main().queryByRole('region', { name: copy.title }) !== null).toBe(expected);
  },
);

test('shows no account actions without an action permission', async () => {
  renderPage(['drivers.view', 'rides.view']);
  await loaded();

  expect(main().queryByRole('region', { name: copy.title })).toBeNull();
});

test('places the actions between the profile and the history', async () => {
  renderPage();
  await loaded();

  expect(main().getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent).slice(0, 2))
    .toEqual([copy.title, 'Verification history']);
  expect(sectionHeading().getAttribute('tabindex')).toBe('-1');
});

const current = (status: string) => json({ ...noRides, current: { ...ride, status } });
test.each([
  ['offline', 'offline', all, json(noRides), copy.offline],
  ['available', 'available', all, json(noRides), copy.available],
  ['reserved', 'reserved', all, json(noRides), copy.reserved],
  ['assigned', 'on_trip', all, current('driver_assigned'), copy.rideCancelled],
  ['arrived', 'on_trip', all, current('driver_arrived'), copy.rideCancelled],
  ['in progress', 'on_trip', all, current('in_progress'), copy.rideInProgress],
  ['no rides.view', 'on_trip', all.filter((p) => p !== 'rides.view'), current('driver_assigned'), copy.onTrip],
  ['rides failed', 'on_trip', all, fail(500), copy.onTrip],
  ['no current ride', 'on_trip', all, json(noRides), copy.onTrip],
  ['another status', 'on_trip', all, current('searching'), copy.onTrip],
  ['already finished', 'on_trip', all, json({ current: { ...ride, status: 'driver_assigned' }, items: [ride], nextCursor: null }), copy.onTrip],
] as const)('says what suspending does: %s', async (_case, availability, permissions, rides, text) => {
  on(`GET ${detailApi}`, json({ ...driver, availability }));
  on(`GET ${ridesApi}`, rides);
  renderPage([...permissions]);
  await loaded();

  await openStep('suspend');

  expect(statusLines()).toContain(text);
  expect(panel().getByText(copy.mayChange)).toBeDefined();
  expect(panel().queryByText(copy.final)).toBeNull();
  expect(confirmButton('suspend').disabled).toBe(false);
  if (!(permissions as readonly string[]).includes('rides.view')) expect(reads(ridesApi)).toBe(0);
});

test.each([
  ['ban', 'verified', copy.offline, [copy.final, copy.mayChange]],
  ['unsuspend', 'suspended', copy.restored, []],
  ['forceLogout', 'verified', copy.signedOut, []],
] as const)('says what %s does', async (action, verification, text, extra) => {
  on(`GET ${detailApi}`, json({ ...driver, verification }));
  renderPage();
  await loaded();

  await openStep(action);

  expect(statusLines()).toContain(text);
  for (const line of [copy.final, copy.mayChange]) {
    expect(panel().queryByText(line) !== null).toBe((extra as readonly string[]).includes(line));
  }
  expect(panel().getByRole('heading', { level: 3, name: copy.question[action] })).toBeDefined();
  expect(field().required).toBe(action === 'ban');
  expect(field().maxLength).toBe(1000);
  expect(main().getByText(action === 'ban' ? copy.reason : copy.optionalReason)).toBeDefined();
});

test('reads the driver and the rides once more on opening, and holds Confirm until they answer', async () => {
  const detail = held();
  on(`GET ${detailApi}`, json(driver), detail.reply);
  renderPage();
  await loaded();
  expect([reads(detailApi), reads(ridesApi)]).toEqual([1, 1]);

  fireEvent.click(button(copy.open.suspend));
  type('Fraud report');
  fireEvent.click(confirmButton('suspend'));

  await waitFor(() => expect(statusLines()).toContain(copy.checking));
  expect(confirmButton('suspend').getAttribute('aria-disabled')).toBe('true');
  expect(confirmButton('suspend').disabled).toBe(false);
  confirmButton('suspend').focus();
  fireEvent.click(confirmButton('suspend'));
  await nothingSent();
  expect([reads(detailApi), reads(ridesApi)]).toEqual([2, 2]);

  await detail.resolve(json(driver));
  await ready('suspend');
  expect(document.activeElement).toBe(confirmButton('suspend'));
  expect(sent()).toEqual([]);
});

test('holds Confirm during the first re-read without rides.view too', async () => {
  const detail = held();
  on(`GET ${detailApi}`, json(driver), detail.reply);
  renderPage(['drivers.view', 'drivers.suspend']);
  await loaded();

  fireEvent.click(button(copy.open.suspend));
  fireEvent.click(confirmButton('suspend'));
  await waitFor(() => expect(statusLines()).toContain(copy.checking));
  fireEvent.click(confirmButton('suspend'));

  await nothingSent();
});

test('holds Confirm until slower rides answer, and reads them again when another action opens', async () => {
  const slow = held();
  on(`GET ${detailApi}`, json({ ...driver, availability: 'on_trip' }));
  on(`GET ${ridesApi}`, json(noRides), slow.reply, current('in_progress'));
  renderPage();
  await loaded();

  fireEvent.click(button(copy.open.suspend));
  await waitFor(() => expect([reads(detailApi), reads(ridesApi)]).toEqual([2, 2]));
  await act(() => new Promise((resolve) => { setTimeout(resolve, 0); })); // the driver has answered
  expect(statusLines()).toContain(copy.checking);
  fireEvent.click(confirmButton('suspend'));
  await nothingSent();

  await slow.resolve(current('driver_arrived'));
  await ready('suspend');
  expect(statusLines()).toContain(copy.rideCancelled);

  await openStep('ban');
  expect(statusLines()).toContain(copy.rideInProgress);
  expect(reads(ridesApi)).toBe(3);
});

test('does not trust the last known ride once the rides fail to load', async () => {
  on(`GET ${detailApi}`, json({ ...driver, availability: 'on_trip' }));
  on(`GET ${ridesApi}`, current('driver_assigned'), fail(500));
  renderPage();
  await loaded();

  await openStep('suspend');

  expect(statusLines()).toContain(copy.onTrip);
});

test('focuses the step, and Cancel sends nothing and goes back to the button', async () => {
  on(`POST ${posts.ban}`, done.ban);
  renderPage();
  await loaded();

  await openStep('ban');
  const heading = panel().getByRole('heading', { name: copy.question.ban });
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(heading);
  type('Draft');
  fireEvent.click(button(copy.cancel));

  expect(query(copy.confirm.ban)).toBeNull();
  expect(document.activeElement).toBe(button(copy.open.ban));
  expect(sent()).toEqual([]);

  await openStep('ban');
  expect(field().value).toBe('');
  confirm('ban', '  Fraud report  ');

  await waitFor(() => expect(statusLines()).toContain(copy.done.ban));
  expect(sent()).toEqual([
    { url: posts.ban, body: { reason: 'Fraud report' }, csrf: 'staff-csrf-token', key: expect.stringMatching(/^[0-9a-f-]{36}$/) as string },
  ]);
});

test('opening another action replaces the step and its draft', async () => {
  renderPage();
  await loaded();

  await openStep('suspend');
  type('Draft');
  await openStep('ban');

  expect(query(copy.confirm.suspend)).toBeNull();
  expect(field().value).toBe('');
  expect(document.activeElement).toBe(panel().getByRole('heading', { name: copy.question.ban }));
});

test.each(['', '   '])('asks for a ban reason instead of sending %j', async (reason) => {
  renderPage();
  await loaded();
  await openStep('ban');

  confirm('ban', reason);

  const alert = panel().getByRole('alert');
  expect(alert.textContent).toBe(copy.invalidReason);
  await nothingSent();
  expect(field().getAttribute('aria-invalid')).toBe('true');
  expect(field().getAttribute('aria-describedby')).toBe(alert.id);
  expect(document.activeElement).toBe(field());
  expect(sent()).toEqual([]);
});

test('refuses a note the contract refuses', async () => {
  renderPage();
  await loaded();
  await openStep('suspend');

  confirm('suspend', 'a\0b');

  expect(panel().getByRole('alert').textContent).toBe(copy.invalidNote);
  await nothingSent();
});

test.each(['suspend', 'unsuspend', 'forceLogout'] as const)('leaves a blank %s note out', async (action) => {
  on(`GET ${detailApi}`, json({ ...driver, verification: action === 'unsuspend' ? 'suspended' : 'verified' }));
  on(`POST ${posts[action]}`, done[action]);
  renderPage();
  await loaded();
  await openStep(action);

  confirm(action, '   ');

  await waitFor(() => expect(statusLines()).toContain(copy.done[action]));
  expect(sent()).toEqual([expect.objectContaining({ url: posts[action], body: {} })]);
});

test.each([
  ['suspend', 'verified', 'Suspended'],
  ['unsuspend', 'suspended', 'Verified'],
  ['ban', 'verified', 'Banned'],
  ['forceLogout', 'verified', 'Verified'],
] as const)('%s: sends once, shows the new state and reads again', async (action, verification, after) => {
  const next = action === 'forceLogout' ? driver : { ...driver, verification: after.toLowerCase() };
  // The re-read answers late: the state shown comes from the write's answer
  const reread = held();
  on(`GET ${detailApi}`, json({ ...driver, verification }), json({ ...driver, verification }), reread.reply);
  on(`POST ${posts[action]}`, done[action]);
  renderPage();
  await loaded();
  await openStep(action);

  confirm(action);

  expect(document.activeElement).toBe(sectionHeading());
  await waitFor(() => expect(reads(detailApi)).toBe(3));
  expect(value('Verification')).toBe(after);
  expect(statusLines()).toContain(copy.working);
  expect(confirmButton(action).disabled).toBe(true);
  expect(button(copy.cancel).disabled).toBe(true);
  expect(button(copy.open.forceLogout).disabled).toBe(true);
  expect(field().disabled).toBe(true);
  await reread.resolve(json(next));

  await waitFor(() => expect(statusLines()).toContain(copy.done[action]));
  expect(query(copy.confirm[action])).toBeNull();
  expect(statusLines()).not.toContain(copy.closed);
  expect(button(copy.open.forceLogout).disabled).toBe(false);
  expect(document.activeElement).toBe(sectionHeading());
  expect([reads(detailApi), reads(ridesApi)]).toEqual([3, 3]);
  expect(sent()).toEqual([expect.objectContaining({ url: posts[action], body: { reason: 'Fraud report' }, csrf: 'staff-csrf-token' })]);
});

test('a double click in one tick sends one request', async () => {
  on(`POST ${posts.suspend}`, held().reply);
  renderPage();
  await loaded();
  await openStep('suspend');

  act(() => {
    confirmButton('suspend').click();
    confirmButton('suspend').click();
  });

  await waitFor(() => expect(statusLines()).toContain(copy.working));
  expect(sent()).toHaveLength(1);
});

test('a driver that fails to reload blocks the actions and keeps the draft until it loads', async () => {
  on(`GET ${detailApi}`, json(driver), json(driver), fail(500), json(driver));
  const { client } = renderPage();
  await loaded();
  await openStep('suspend');
  type('Draft');

  await refetch(client);

  await waitFor(() => expect(statusLines()).toContain(copy.stale));
  expect(field().value).toBe('Draft');
  expect(button(copy.open.ban).disabled).toBe(true);
  expect(confirmButton('suspend').getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(confirmButton('suspend'));
  await nothingSent();

  fireEvent.click(button(strings.drivers.retry));
  await ready('suspend');
  expect(statusLines()).toContain(copy.offline);
  expect(button(copy.open.ban).disabled).toBe(false);
  expect(field().value).toBe('Draft');
});

test('Cancel on a driver that failed to reload keeps focus in the section', async () => {
  on(`GET ${detailApi}`, json(driver), json(driver), fail(500));
  const { client } = renderPage();
  await loaded();
  await openStep('suspend');
  await refetch(client);
  await waitFor(() => expect(statusLines()).toContain(copy.stale));

  fireEvent.click(button(copy.cancel));

  expect(document.activeElement).toBe(sectionHeading());
});

test.each([
  ['DRIVER_STATE', conflict('DRIVER_STATE'), copy.errors.state],
  ['DRIVER_BUSY', conflict('DRIVER_BUSY'), copy.errors.busy],
  ['DRIVER_IN_PROGRESS', conflict('DRIVER_IN_PROGRESS'), copy.errors.inProgress],
  ['an unresolved key', conflict('IDEMPOTENCY_OUTCOME_UNRESOLVED'), copy.errors.unknown],
  ['a bare 409', fail(409), copy.errors.unknown],
  ['400', fail(400), copy.errors.refused],
  ['422', fail(422), copy.errors.refused],
  ['404', fail(404), copy.errors.notFound],
  ['500', fail(500), copy.errors.unknown],
  ['no network', offline, copy.errors.unknown],
  ['an unreadable answer', json({ surprise: true }), copy.errors.unknown],
])('%s keeps the step and says what happened', async (_case, reply, message) => {
  on(`POST ${posts.suspend}`, reply);
  renderPage();
  await loaded();
  await openStep('suspend');

  confirm('suspend');

  await waitFor(() => expect(panel().getByRole('alert').textContent).toBe(message));
  await waitFor(() => expect(confirmButton('suspend').disabled).toBe(false));
  expect(field().value).toBe('Fraud report');
  expect([reads(detailApi), reads(ridesApi)]).toEqual([3, 3]);
});

test.each([
  ['500', fail(500), copy.errors.unknownSignOut],
  ['no network', offline, copy.errors.unknownSignOut],
  ['a 200 for a 204', fail(200), copy.errors.unknownSignOut],
  ['409', conflict('IDEMPOTENCY_OUTCOME_UNRESOLVED'), copy.errors.unknown],
  ['404', fail(404), copy.errors.notFound],
])('force logout after %s says whether repeating is safe', async (_case, reply, message) => {
  on(`POST ${posts.forceLogout}`, reply);
  renderPage();
  await loaded();
  await openStep('forceLogout');

  confirm('forceLogout');

  await waitFor(() => expect(panel().getByRole('alert').textContent).toBe(message));
});

test('a 403 reads the permissions again, and the message outlives every action', async () => {
  on(`POST ${posts.suspend}`, fail(403));
  on('GET /admin/auth/me', json(me(['drivers.view', 'rides.view'])));
  renderPage();
  await loaded();
  await openStep('suspend');

  confirm('suspend');

  await waitFor(() => expect(query(copy.open.forceLogout)).toBeNull());
  await waitFor(() => expect(panel().queryByRole('button')).toBeNull());
  expect(reads('/admin/auth/me')).toBe(1);
  expect(panel().getByRole('alert').textContent).toBe(copy.errors.forbidden);
  expect(statusLines()).not.toContain(copy.closed);
  expect(document.activeElement).toBe(sectionHeading());
});

test('a key is sent again only for the same reason after an unknown outcome', async () => {
  on(`POST ${posts.forceLogout}`, fail(500), offline, fail(500), conflict(), fail(500), fail(500));
  renderPage();
  await loaded();
  await openStep('forceLogout');
  const send = async (reason: string, count: number) => {
    confirm('forceLogout', reason);
    await waitFor(() => expect(sent()).toHaveLength(count));
    await waitFor(() => expect(confirmButton('forceLogout').disabled).toBe(false));
    await ready('forceLogout');
  };

  await send('first', 1);
  await send(' first ', 2); // the same once parsed
  await send('second', 3); // another reason
  await send('second', 4); // unknown before: same key, answered 409
  await send('second', 5); // after a 4xx
  fireEvent.click(button(copy.cancel));
  await openStep('forceLogout');
  await send('second', 6); // after Cancel

  const keys = sent().map(({ key }) => key);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
  expect(keys[3]).toBe(keys[2]);
  expect(keys[4]).not.toBe(keys[3]);
  expect(keys[5]).not.toBe(keys[4]);
});

test.each([
  ['the same action reopened', 'forceLogout'],
  ['another action', 'suspend'],
] as const)('never carries a key into %s', async (_case, other) => {
  on(`POST ${posts.forceLogout}`, fail(500));
  on(`POST ${posts.suspend}`, fail(500));
  renderPage();
  await loaded();
  await openStep('forceLogout');
  confirm('forceLogout');
  await waitFor(() => expect(panel().getByRole('alert')).toBeDefined());
  await waitFor(() => expect(button(copy.open[other]).disabled).toBe(false));

  await openStep(other);
  expect(panel().queryByRole('alert')).toBeNull();
  confirm(other);
  await waitFor(() => expect(sent()).toHaveLength(2));

  expect(sent()[1].key).not.toBe(sent()[0].key);
});

test('a state that moved under the open step closes it for good', async () => {
  on(`GET ${detailApi}`, json(driver), json({ ...driver, verification: 'suspended' }), json(driver));
  const { client } = renderPage();
  await loaded();

  fireEvent.click(button(copy.open.suspend));

  await waitFor(() => expect(query(copy.confirm.suspend)).toBeNull());
  expect(statusLines()).toContain(copy.closed);
  expect(document.activeElement).toBe(sectionHeading());

  await refetch(client);

  await waitFor(() => expect(query(copy.open.suspend)).not.toBeNull());
  expect(query(copy.confirm.suspend)).toBeNull();
  expect(sent()).toEqual([]);
});

test('a lost permission closes the step without stealing focus', async () => {
  const { client } = renderPage();
  await loaded();
  await openStep('suspend');
  const link = main().getByRole('link', { name: strings.drivers.back });
  link.focus();

  act(() => { client.setQueryData(meKey, me(['drivers.view'])); });

  await waitFor(() => expect(query(copy.confirm.suspend)).toBeNull());
  expect(statusLines()).toContain(copy.closed);
  expect(document.activeElement).toBe(link);
});

test('a failed write whose re-read moves the state closes the step under its own message', async () => {
  on(`GET ${detailApi}`, json(driver), json(driver), json({ ...driver, verification: 'banned' }));
  on(`POST ${posts.suspend}`, conflict('DRIVER_STATE'));
  renderPage();
  await loaded();
  await openStep('suspend');

  confirm('suspend');

  await waitFor(() => expect(query(copy.confirm.suspend)).toBeNull());
  expect(panel().getByRole('alert').textContent).toBe(copy.errors.state);
  expect(statusLines()).not.toContain(copy.closed);
  expect(value('Verification')).toBe('Banned');
});

test('sign-out during a write leaves no driver data in the cache', async () => {
  const write = held();
  on(`POST ${posts.suspend}`, write.reply);
  on('POST /admin/auth/logout', fail(204));
  on('GET /admin/auth/me', fail(401));
  const { client } = renderPage();
  await loaded();
  await openStep('suspend');
  confirm('suspend');
  await waitFor(() => expect(sent()).toHaveLength(1));

  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
  await write.resolve(done.suspend);

  // The page may render once more before it unmounts, which leaves an empty query behind
  const left = client.getQueryCache().findAll({ queryKey: ['drivers'] }).filter(({ state }) => state.data !== undefined);
  expect(left).toEqual([]);
});

test('a write answered after a staff switch leaves the new session alone', async () => {
  const write = held();
  on(`POST ${posts.suspend}`, write.reply);
  const { client } = renderPage();
  await loaded();
  await openStep('suspend');
  confirm('suspend');
  await waitFor(() => expect(sent()).toHaveLength(1));

  const other = me(all);
  other.staff.id = '123e4567-e89b-42d3-a456-426614174099';
  await act(() => setSession(client, other));
  await waitFor(() => expect(reads(detailApi)).toBe(3));
  await loaded();
  await write.resolve(done.suspend);

  expect(reads(detailApi)).toBe(3);
  expect(value('Verification')).toBe('Verified');
  expect(statusLines()).not.toContain(copy.done.suspend);
});

test('Try again on the driver reads the rides again, so the open step is not behind them', async () => {
  const onTrip = json({ ...driver, availability: 'on_trip' });
  on(`GET ${detailApi}`, onTrip, fail(500), onTrip);
  on(`GET ${ridesApi}`, current('in_progress'), current('in_progress'), current('driver_assigned'));
  renderPage();
  await loaded();
  fireEvent.click(button(copy.open.suspend));
  await waitFor(() => expect(statusLines()).toContain(copy.stale));

  fireEvent.click(button(strings.drivers.retry));
  await ready('suspend');

  await waitFor(() => expect(statusLines()).toContain(copy.rideCancelled));
});

test('a move never sends a key again, not even after an unknown outcome', async () => {
  on(`POST ${posts.suspend}`, fail(500));
  renderPage();
  await loaded();
  await openStep('suspend');
  for (const count of [1, 2]) {
    confirm('suspend');
    await waitFor(() => expect(sent()).toHaveLength(count));
    await ready('suspend');
    await waitFor(() => expect(confirmButton('suspend').disabled).toBe(false));
  }

  expect(sent()[1].key).not.toBe(sent()[0].key);
});

test('a write still blocks after leaving the driver and coming back', async () => {
  const write = held();
  on(`POST ${posts.forceLogout}`, write.reply);
  const { router } = renderPage();
  await loaded();
  await openStep('forceLogout');
  confirm('forceLogout');
  await waitFor(() => expect(sent()).toHaveLength(1));

  await act(() => router.navigate('/drivers'));
  await act(() => router.navigate(`/drivers/${driverId}`));
  await loaded();

  expect(statusLines()).toContain(copy.working);
  for (const action of allowedIn.verified) expect(button(copy.open[action]).disabled).toBe(true);
  await write.resolve(done.forceLogout);
  await waitFor(() => expect(button(copy.open.forceLogout).disabled).toBe(false));
  expect(statusLines()).not.toContain(copy.working);
  expect(sent()).toHaveLength(1);
});

test('a driver read started during the write cannot bring the old state back', async () => {
  const write = held();
  const older = held();
  // The read after the write stays unanswered, so only the write's answer can show the new state
  on(`GET ${detailApi}`, json(driver), json(driver), older.reply, held().reply);
  on(`POST ${posts.suspend}`, write.reply);
  const { client } = renderPage();
  await loaded();
  await openStep('suspend');
  confirm('suspend');
  await waitFor(() => expect(sent()).toHaveLength(1));
  act(() => { void client.refetchQueries({ queryKey: ['drivers'], type: 'active' }); });
  await waitFor(() => expect(reads(detailApi)).toBe(3));

  await write.resolve(done.suspend);
  await waitFor(() => expect(reads(detailApi)).toBe(4));
  await older.resolve(json(driver));
  await act(() => new Promise((resolve) => { setTimeout(resolve, 0); }));

  expect(value('Verification')).toBe('Suspended');
});

test.each([
  ['a code', json({ code: 'DRIVER_BUSY' }, 409), 'DRIVER_BUSY'],
  ['no body', fail(409), undefined],
  ['text', () => new Response('<html>', { status: 409 }), undefined],
  ['null', json(null, 409), undefined],
  ['a number', json(5, 409), undefined],
  ['a number for a code', json({ code: 5 }, 409), undefined],
])('reads the code of an error body with %s', async (_case, reply, code) => {
  on('GET /admin/thing', reply);

  const error = await request(new QueryClient(), '/admin/thing', () => null).catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 409, code });
});

// The user page: the same person, force logout only
const userPath = `/users/${driverId}`;
const userApi = `/admin${userPath}`;
const userAll: AdminPermission[] = [...all, 'users.view'];
const user = { userId: driverId, maskedPhone: '+855•••••432', roles: ['rider', 'driver'], createdAt: date, devices: [] };

function onUser() {
  on(`GET ${userApi}`, json(user));
  on(`GET ${userApi}/rides`, json(noRides));
  on(`GET ${userApi}/ratings`, json({ count: 0, average: null, items: [], nextCursor: null }));
}

async function userLoaded() {
  await screen.findByText(user.maskedPhone);
  await waitFor(() => expect(screen.getByRole('main').textContent).not.toContain('Loading'));
}

test('the user page offers force logout only, and the step reads no rides', async () => {
  onUser();
  on(`POST ${posts.forceLogout}`, done.forceLogout);
  renderPage(userAll, userPath);
  await userLoaded();
  expect(shownActions()).toEqual(['forceLogout']);

  await openStep('forceLogout');
  expect(statusLines()).toContain(copy.signedOut);
  expect(panel().getByRole('heading', { level: 3, name: copy.question.forceLogout })).toBeDefined();
  expect([reads(userApi), reads(`${userApi}/rides`)]).toEqual([2, 1]);
  confirm('forceLogout', '  Lost phone  ');

  await waitFor(() => expect(statusLines()).toContain(copy.done.forceLogout));
  expect(sent()).toEqual([{ url: posts.forceLogout, body: { reason: 'Lost phone' }, key: expect.any(String) as unknown, csrf: 'staff-csrf-token' }]);
  expect(reads(userApi)).toBe(3);
});

test('the user page has no account actions without users.force_logout, and reads no rides without rides.view', async () => {
  onUser();
  renderPage(['users.view', 'drivers.suspend', 'drivers.unsuspend', 'drivers.ban'], userPath);
  await userLoaded();

  expect(main().queryByRole('region', { name: copy.title })).toBeNull();
  expect(reads(`${userApi}/rides`)).toBe(0);
});

test.each([
  ['driver', 'user', `/drivers/${driverId}`, userPath],
  ['user', 'driver', userPath, `/drivers/${driverId}`],
])('a sign-out sent from the %s page blocks the %s page too', async (_from, _to, from, to) => {
  onUser();
  const write = held();
  on(`POST ${posts.forceLogout}`, write.reply);
  const { router } = renderPage(userAll, from);
  await openStep('forceLogout');
  confirm('forceLogout');
  await waitFor(() => expect(sent()).toHaveLength(1));

  await act(() => router.navigate(to));

  await waitFor(() => expect(statusLines()).toContain(copy.working));
  expect(button(copy.open.forceLogout).disabled).toBe(true);
  await write.resolve(done.forceLogout);
  await waitFor(() => expect(button(copy.open.forceLogout).disabled).toBe(false));
  expect(sent()).toHaveLength(1);
});
