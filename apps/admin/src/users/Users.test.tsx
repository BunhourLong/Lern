import type {
  AdminPermission,
  AdminUserDetail,
  AdminUserNote,
  AdminUserRatingsPage,
  AdminUserRidesPage,
  StaffMeResponse,
} from '@lern/contracts';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey, request } from '../auth/api';
import { strings } from '../strings/strings';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const otherStaffId = '123e4567-e89b-42d3-a456-426614174099';
const userId = '123e4567-e89b-42d3-a456-42661417400c';
const otherId = '123e4567-e89b-42d3-a456-42661417400d';
const noteId = '123e4567-e89b-42d3-a456-42661417400a';
const rideId = '123e4567-e89b-42d3-a456-426614174011';
const date = '2026-12-09T08:00:00.000Z';
const shownDate = new Date(date).toLocaleString();
// Synthetic; its digits appear in no id or date here
const phone = '+85598765432';
const typed = '098 765 432';
const fullNumber = /765\s?432/;

const user: AdminUserDetail = {
  userId, maskedPhone: '+855•••••432', roles: ['rider', 'driver'], createdAt: date,
  devices: [{ platform: 'android', locale: 'km', updatedAt: date }],
};
const other: AdminUserDetail = { ...user, userId: otherId, maskedPhone: '+855•••••111', roles: ['rider'], devices: [] };
const note: AdminUserNote = { id: noteId, body: 'First line\nSecond \u202eline', authorName: 'Sokha', createdAt: date };
const rides: AdminUserRidesPage = {
  current: null,
  items: [{ id: rideId, status: 'completed', vehicleType: 'moto', fare: { amountMinor: 7500, currency: 'KHR' }, createdAt: date }],
  nextCursor: null,
};
const ratings: AdminUserRatingsPage = { count: 1, average: 5, items: [{ stars: 5, comment: null, createdAt: date }], nextCursor: null };
const noRides: AdminUserRidesPage = { current: null, items: [], nextCursor: null };
const noRatings: AdminUserRatingsPage = { count: 0, average: null, items: [], nextCursor: null };

const path = `/users/${userId}`;
const otherPath = `/users/${otherId}`;
const detailApi = '/admin' + path;
const notesApi = `${detailApi}/notes`;
const ridesApi = `${detailApi}/rides`;
const ratingsApi = `${detailApi}/ratings`;
const revealApi = `${detailApi}/phone/reveal`;
const searchApi = '/admin/users/search';
const all: AdminPermission[] = ['users.view', 'users.phone.reveal', 'users.note', 'users.force_logout', 'rides.view', 'drivers.view'];
const copy = strings.users;
const actionsCopy = strings.accountActions;

type Reply = () => Response | Promise<Response>;
const replies = new Map<string, Reply[]>();
const fetchMock = vi.fn<typeof fetch>();

// Queued replies per "METHOD url"; the last one repeats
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
  for (const person of [user, other]) {
    const api = `/admin/users/${person.userId}`;
    on(`GET ${api}`, json(person));
    on(`GET ${api}/notes`, json({ items: [], nextCursor: null }));
    on(`GET ${api}/rides`, json(noRides));
    on(`GET ${api}/ratings`, json(noRatings));
  }
  on(`GET ${notesApi}`, json({ items: [note], nextCursor: null }));
  on(`GET ${ridesApi}`, json(rides));
  on(`GET ${ratingsApi}`, json(ratings));
  on(`POST ${revealApi}`, json({ phone }));
  on(`POST ${searchApi}`, json({ user }));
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

const requested = () => fetchMock.mock.calls.map(([url]) => url as string);
const posts = (url: string) => fetchMock.mock.calls
  .filter(([to, init]) => to === url && init?.method === 'POST')
  .map(([, init]) => ({
    body: JSON.parse(init!.body as string) as unknown,
    key: new Headers(init!.headers).get('Idempotency-Key'),
    csrf: new Headers(init!.headers).get('X-CSRF-Token'),
  }));
const main = () => within(screen.getByRole('main'));
const section = (name: string) => within(main().getByRole('region', { name }));
const sectionNames = ['Phone', 'Account actions', 'Devices', 'Notes', 'Rides', 'Ratings'];
const value = (term: string) => main().getByText(term, { selector: 'dt' }).nextElementSibling!;
const rowText = (area: ReturnType<typeof section>) => area.getAllByRole('row').slice(1).map((row) => row.textContent);
// A write or a late answer acts a few microtasks later
const tick = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }));
const go = (router: ReturnType<typeof renderAt>['router'], to: string) => act(() => router.navigate(to));
const refetch = (client: QueryClient, queryKey: readonly string[]) => act(() => client.refetchQueries({ queryKey, type: 'active' }));

async function loaded(id = userId) {
  await waitFor(() => expect(value(copy.userId).textContent).toBe(id));
  await waitFor(() => expect(screen.getByRole('main').textContent).not.toContain('Loading'));
}

async function signOutElsewhere(client: QueryClient) {
  await act(() => request(client, '/admin/thing', () => null).catch(() => undefined));
  await screen.findByRole('heading', { name: 'Sign in' });
}
async function signOut() {
  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
}

// The number must be nowhere a later view or person could read it
function expectNumberNowhere(client: QueryClient, router: ReturnType<typeof renderAt>['router']) {
  const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].map((node) => node.value);
  expect(document.body.innerHTML).not.toMatch(fullNumber);
  expect(JSON.stringify([
    fields,
    client.getQueryCache().getAll().map((query) => [query.queryKey, query.state.data]),
    client.getMutationCache().getAll().map((mutation) => [mutation.options.mutationKey, mutation.state.variables, mutation.state.data]),
    router.state.location,
    { ...localStorage },
    { ...sessionStorage },
    document.title,
  ])).not.toMatch(fullNumber);
}

const lookupField = () => main().getByRole<HTMLInputElement>('textbox', { name: copy.query });
const searchButton = () => main().getByRole('button', { name: copy.search });
function lookUp(text: string) {
  fireEvent.change(lookupField(), { target: { value: text } });
  fireEvent.click(searchButton());
}

const openReveal = () => fireEvent.click(section('Phone').getByRole('button', { name: copy.reveal.open }));
const reasonField = () => section('Phone').getByRole<HTMLTextAreaElement>('textbox', { name: actionsCopy.reason });
const confirmReveal = () => section('Phone').getByRole<HTMLButtonElement>('button', { name: copy.reveal.confirm });
function sendReveal(reason = 'Caller asked') {
  fireEvent.change(reasonField(), { target: { value: reason } });
  fireEvent.click(confirmReveal());
}
async function reveal() {
  openReveal();
  sendReveal();
  await section('Phone').findByText(phone);
}

const noteField = () => section('Notes').getByRole<HTMLTextAreaElement>('textbox', { name: copy.notes.field });
const addButton = () => section('Notes').getByRole<HTMLButtonElement>('button', { name: copy.notes.add });
const blocked = () => addButton().getAttribute('aria-disabled') === 'true';
function addNote(text: string) {
  fireEvent.change(noteField(), { target: { value: text } });
  fireEvent.click(addButton());
}

test.each(['/users', path])('denies %s and hides the link without users.view', (to) => {
  renderAt(to, ['drivers.view', 'users.note', 'users.phone.reveal', 'users.force_logout']);

  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: copy.title })).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('lists Users after Drivers', () => {
  renderAt('/users');

  const links = within(screen.getByRole('navigation')).getAllByRole('link').map((link) => link.textContent);
  expect(links.slice(links.indexOf('Drivers'), links.indexOf('Drivers') + 2)).toEqual(['Drivers', 'Users']);
  expect(main().getByRole('heading', { level: 1, name: 'Users' }).getAttribute('tabindex')).toBe('-1');
  expect(document.title).toBe(strings.app.title('Users'));
  expect(lookupField().getAttribute('autocomplete')).toBe('off');
});

test('opens a user by a trimmed, lower-cased ID without a search', async () => {
  const { router } = renderAt('/users');

  lookUp(`  ${userId.toUpperCase()}  `);

  await loaded();
  expect(router.state.location.pathname).toBe(path);
  expect(requested()).not.toContain(searchApi);
  await waitFor(() => expect(document.activeElement).toBe(main().getByRole('heading', { level: 1, name: 'User' })));
});

// The last two have digits that alone would pass as a number: a cut-off ID, and a letter outside ASCII
test.each(['', 'not-a-user', '01234', '+1 555 010 0100', '123e4567-e89b', 'ក012 345 678'])('refuses %j and sends nothing', async (text) => {
  renderAt('/users');

  lookUp(text);

  const error = main().getByRole('alert');
  expect(error.textContent).toBe(copy.invalidQuery);
  expect(lookupField().getAttribute('aria-invalid')).toBe('true');
  expect(lookupField().getAttribute('aria-describedby')).toBe(error.id);
  expect(document.activeElement).toBe(lookupField());
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('finds a user by phone, with the number in the request body only', async () => {
  const { client, router } = renderAt('/users');

  lookUp(typed);

  await loaded();
  expect(router.state.location.pathname).toBe(path);
  expect(posts(searchApi)).toEqual([{ body: { phone }, key: null, csrf: 'staff-csrf-token' }]);
  expect(requested().join()).not.toMatch(fullNumber);
  expectNumberNowhere(client, router);
});

test('says when no user is found, and clears that on the next search', async () => {
  const second = held();
  on(`POST ${searchApi}`, json({ user: null }), second.reply);
  const { router } = renderAt('/users');

  lookUp(typed);
  await screen.findByText(copy.noMatch);
  expect(main().getByRole('status').textContent).toBe(copy.noMatch);
  lookUp(typed);

  expect(main().queryByText(copy.noMatch)).toBeNull();
  expect(main().getByRole('status').textContent).toBe(copy.searching);
  await second.resolve(json({ user: null }));
  expect(router.state.location.pathname).toBe('/users');
});

test.each([
  ['403', fail(403), copy.searchForbidden],
  ['429', fail(429), copy.searchLimited],
  ['500', fail(500), copy.searchFailed],
  ['offline', offline, copy.searchFailed],
  ['unreadable answer', json({ surprise: true }), copy.searchFailed],
])('words a search that answers %s', async (_case, reply, message) => {
  on(`POST ${searchApi}`, reply);
  renderAt('/users');

  lookUp(typed);

  await waitFor(() => expect(main().getByRole('alert').textContent).toBe(message));
});

test.each([['another search', typed], ['an invalid entry', 'nope']])('%s drops the last search’s alert', async (_case, text) => {
  on(`POST ${searchApi}`, fail(500), held().reply);
  renderAt('/users');
  lookUp(typed);
  await screen.findByText(copy.searchFailed);

  lookUp(text);

  expect(main().queryByText(copy.searchFailed)).toBeNull();
});

test('sends one search at a time', async () => {
  const search = held();
  on(`POST ${searchApi}`, search.reply);
  renderAt('/users');

  lookUp(typed);
  fireEvent.click(searchButton());
  fireEvent.submit(lookupField().form!);
  await tick();

  expect(posts(searchApi)).toHaveLength(1);
  expect(searchButton().getAttribute('aria-disabled')).toBe('true');
  expect(lookupField().readOnly).toBe(true);
  await search.resolve(json({ user: null }));
  expect(searchButton().getAttribute('aria-disabled')).toBe('false');
  expect(lookupField().readOnly).toBe(false);
});

test.each([['another page', ['/']], ['another page and back', ['/', '/users']]])(
  'a search answered after leaving for %s moves nobody',
  async (_case, pages) => {
    const search = held();
    on(`POST ${searchApi}`, search.reply);
    const { client, router } = renderAt('/users');
    lookUp(typed);
    await tick();

    for (const page of pages) await go(router, page);
    await search.resolve(json({ user }));
    await tick();

    expect(router.state.location.pathname).toBe(pages.at(-1));
    expectNumberNowhere(client, router);
  },
);

test.each(['a 401 elsewhere', 'sign-out'])('a search answered after %s moves nobody', async (end) => {
  const search = held();
  on(`POST ${searchApi}`, search.reply);
  const { client, router } = renderAt('/users');
  // A stray move is redirected to sign-in at once: record every path, not the last one
  const visited: string[] = [];
  router.subscribe(({ location }) => visited.push(location.pathname));
  lookUp(typed);
  await tick();

  if (end === 'sign-out') await signOut();
  else await signOutElsewhere(client);
  await search.resolve(json({ user }));
  await tick();

  expect(router.state.location.pathname).toBe('/login');
  expect(visited).not.toContain(path);
  expectNumberNowhere(client, router);
});

test('a search answered after another staff member signs in moves nobody and forgets the number', async () => {
  const search = held();
  on(`POST ${searchApi}`, search.reply);
  on('GET /admin/auth/me', json(me(all, otherStaffId)));
  const { client, router } = renderAt('/users');
  lookUp(typed);
  await tick();

  await refetch(client, meKey);
  await tick();
  expectNumberNowhere(client, router);
  await search.resolve(json({ user }));
  await tick();

  expect(router.state.location.pathname).toBe('/users');
});

test('reads an upper-case URL as the same user', async () => {
  renderAt(`/users/${userId.toUpperCase()}`);
  await loaded();

  expect(requested()).toEqual([detailApi, notesApi, ridesApi, ratingsApi]);
});

test('rejects a malformed id before making a request', () => {
  renderAt('/users/not-a-uuid');

  expect(screen.getByRole('heading', { name: strings.notFound.title })).toBeDefined();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('shows the profile with a masked phone and the devices', async () => {
  renderAt(path);
  await loaded();

  expect(document.title).toBe(strings.app.title('User'));
  expect(main().getByRole('link', { name: copy.back }).getAttribute('href')).toBe('/users');
  expect(value(copy.phone).querySelector('bdi')!.textContent).toBe(user.maskedPhone);
  expect(value(copy.roles).textContent).toBe('Rider, Driver');
  expect(value(copy.created).querySelector('time')!.dateTime).toBe(date);
  expect(main().getByRole('link', { name: copy.openDriver }).getAttribute('href')).toBe(`/drivers/${userId}`);
  expect(rowText(section('Devices'))).toEqual([`AndroidKhmer${shownDate}`]);
});

test.each([
  ['not a driver', { ...user, roles: ['rider'] }, all],
  ['without drivers.view', user, all.filter((permission) => permission !== 'drivers.view')],
])('has no driver link for a user %s', async (_case, body, permissions) => {
  on(`GET ${detailApi}`, json(body));
  renderAt(path, permissions);
  await loaded();

  expect(main().queryByRole('link', { name: copy.openDriver })).toBeNull();
});

test.each([
  [['users.view'], ['Devices', 'Ratings'], [ratingsApi]],
  [['users.view', 'users.phone.reveal'], ['Phone', 'Devices', 'Ratings'], [ratingsApi]],
  [['users.view', 'users.force_logout'], ['Account actions', 'Devices', 'Ratings'], [ratingsApi]],
  [['users.view', 'users.note'], ['Devices', 'Notes', 'Ratings'], [notesApi, ratingsApi]],
  [['users.view', 'rides.view'], ['Devices', 'Rides', 'Ratings'], [ridesApi, ratingsApi]],
  [all, sectionNames, [notesApi, ridesApi, ratingsApi]],
] as [AdminPermission[], string[], string[]][])('with %j shows and asks for only those sections', async (permissions, shown, urls) => {
  renderAt(path, permissions);

  await loaded();
  expect(requested()).toEqual([detailApi, ...urls]);
  expect(main().getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual(shown);
});

test('asks for no section before the user has answered', async () => {
  const detail = held();
  on(`GET ${detailApi}`, detail.reply);
  renderAt(path);

  expect(screen.getByRole('status').textContent).toBe('Loading user…');
  await tick();
  expect(requested()).toEqual([detailApi]);
  expect(main().queryByRole('region')).toBeNull();
  await detail.resolve(json(user));
  await loaded();
});

test.each([
  ['403', fail(403), copy.forbidden],
  ['404', fail(404), copy.notFound],
  ['500', fail(500), copy.generic],
  ['offline', offline, copy.generic],
])('words a user that answers %s, and tries again', async (_case, reply, message) => {
  on(`GET ${detailApi}`, reply, json(user));
  renderAt(path);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(message));

  fireEvent.click(main().getByRole('button', { name: strings.drivers.retry }));

  await loaded();
});

test.each([[403, copy.forbidden], [500, copy.generic]])('a %i on one section leaves the rest', async (status, message) => {
  on(`GET ${notesApi}`, fail(status), json({ items: [note], nextCursor: null }));
  renderAt(path);
  await loaded();

  expect(section('Notes').getByRole('alert').textContent).toBe(message);
  expect(addButton()).toBeDefined();
  expect(rowText(section('Rides'))).toHaveLength(1);
  expect(rowText(section('Ratings'))).toHaveLength(1);
  fireEvent.click(section('Notes').getByRole('button', { name: 'Try again: notes' }));
  await section('Notes').findByText('Sokha');
});

test('says when there are no devices, notes, rides or ratings', async () => {
  renderAt(otherPath);
  await loaded(otherId);

  expect(section('Devices').getByText(copy.devices.empty)).toBeDefined();
  expect(section('Notes').getByText(copy.notes.empty)).toBeDefined();
  expect(section('Rides').getByText(strings.drivers.noFinishedRides)).toBeDefined();
  expect(section('Ratings').getByText(strings.drivers.noRatings)).toBeDefined();
  expect(main().queryByRole('table')).toBeNull();
});

test('shows notes with their author and date, keeping line breaks and isolating the text', async () => {
  renderAt(path);
  await loaded();

  expect(rowText(section('Notes'))).toEqual([`Sokha${shownDate}${note.body}`]);
  const body = section('Notes').getByRole('table').querySelector('td bdi')!;
  expect(body.textContent).toBe(note.body);
  expect(body.className).toBe('note-body');
});

test('pages the notes with its cursor', async () => {
  on(`GET ${notesApi}`, json({ items: [note], nextCursor: 'next' }));
  on(`GET ${notesApi}?cursor=next`, json({ items: [{ ...note, id: rideId, authorName: 'Dara' }], nextCursor: null }));
  renderAt(path);
  await loaded();

  fireEvent.click(section('Notes').getByRole('button', { name: 'Load more notes' }));

  await section('Notes').findByText('Dara');
  expect(rowText(section('Notes'))).toHaveLength(2);
});

test('reveals the full number against a reason, announces it, and hides it', async () => {
  renderAt(path);
  await loaded();

  openReveal();
  expect(section('Phone').getByRole('heading', { level: 3, name: copy.reveal.question })).toBeDefined();
  expect(section('Phone').getByText(copy.reveal.audited)).toBeDefined();
  expect(reasonField().required).toBe(true);
  expect(reasonField().maxLength).toBe(1000);
  sendReveal('  Caller asked  ');

  const shown = await section('Phone').findByText(phone);
  expect(shown.tagName).toBe('BDI');
  expect(shown.closest('[role="status"]')).not.toBeNull();
  expect(posts(revealApi)).toEqual([{ body: { reason: 'Caller asked' }, key: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown, csrf: 'staff-csrf-token' }]);
  expect(section('Phone').queryByRole('textbox')).toBeNull();
  expect(document.activeElement).toBe(section('Phone').getByRole('heading', { level: 2 }));

  const hide = section('Phone').getByRole('button', { name: copy.reveal.hide });
  // As a keyboard or mouse would: React reuses this button's node, so focus must be moved off it
  hide.focus();
  fireEvent.click(hide);

  expect(main().queryByText(phone)).toBeNull();
  expect(document.activeElement).toBe(section('Phone').getByRole('heading', { level: 2 }));
});

test('cancelling the reveal sends nothing and returns focus', async () => {
  renderAt(path);
  await loaded();
  openReveal();

  fireEvent.click(section('Phone').getByRole('button', { name: actionsCopy.cancel }));

  expect(section('Phone').queryByRole('textbox')).toBeNull();
  expect(document.activeElement).toBe(section('Phone').getByRole('button', { name: copy.reveal.open }));
  await tick();
  expect(posts(revealApi)).toEqual([]);
});

test.each([['blank', '   '], ['1,001 characters', 'a'.repeat(1001)]])('sends no reveal for a %s reason', async (_case, reason) => {
  renderAt(path);
  await loaded();
  openReveal();

  sendReveal(reason);

  const error = section('Phone').getByRole('alert');
  expect(error.textContent).toBe(actionsCopy.invalidReason);
  expect(reasonField().getAttribute('aria-invalid')).toBe('true');
  expect(reasonField().getAttribute('aria-describedby')).toBe(error.id);
  expect(document.activeElement).toBe(reasonField());
  await tick();
  expect(posts(revealApi)).toEqual([]);
});

test('each reveal uses its own key', async () => {
  renderAt(path);
  await loaded();
  await reveal();
  fireEvent.click(section('Phone').getByRole('button', { name: copy.reveal.hide }));

  await reveal();

  const [first, second] = posts(revealApi);
  expect(second.key).not.toBe(first.key);
});

test('a double click reveals once, and the step stays until the answer', async () => {
  const answer = held();
  on(`POST ${revealApi}`, answer.reply);
  renderAt(path);
  await loaded();
  openReveal();

  sendReveal();
  fireEvent.click(confirmReveal());
  fireEvent.submit(reasonField().form!);
  await tick();

  expect(posts(revealApi)).toHaveLength(1);
  expect(confirmReveal().disabled).toBe(true);
  expect(section('Phone').getByRole<HTMLButtonElement>('button', { name: actionsCopy.cancel }).disabled).toBe(true);
  expect(section('Phone').getAllByRole('status').map((node) => node.textContent)).toContain(actionsCopy.working);
  await answer.resolve(json({ phone }));
  await section('Phone').findByText(phone);
});

test.each([
  ['403', fail(403), actionsCopy.errors.forbidden],
  ['404', fail(404), actionsCopy.errors.notFound],
  ['500', fail(500), copy.reveal.failed],
  ['offline', offline, copy.reveal.failed],
])('words a reveal that answers %s, and lets it be sent again', async (_case, reply, message) => {
  on(`POST ${revealApi}`, reply, json({ phone }));
  on('GET /admin/auth/me', json(me(all)));
  renderAt(path);
  await loaded();
  openReveal();

  sendReveal();

  await waitFor(() => expect(section('Phone').getByRole('alert').textContent).toBe(message));
  await tick();
  expect(requested().includes('/admin/auth/me')).toBe(message === actionsCopy.errors.forbidden);
  sendReveal();
  await section('Phone').findByText(phone);
});

// A user already read renders at once from the cache: only the page's key drops what the last one left
async function readOtherFirst() {
  const page = renderAt(otherPath);
  await loaded(otherId);
  await go(page.router, path);
  await loaded();
  return page;
}

test.each([
  ['a new user', async () => {
    const page = renderAt(path);
    await loaded();
    return page;
  }],
  ['a user already read', readOtherFirst],
])('a reveal answered after moving to %s shows the number to nobody', async (_case, start) => {
  const answer = held();
  on(`POST ${revealApi}`, answer.reply);
  const { client, router } = await start();
  openReveal();
  sendReveal();
  await tick();

  await go(router, otherPath);
  await loaded(otherId);
  await answer.resolve(json({ phone }));
  await tick();

  expectNumberNowhere(client, router);
  await go(router, path);
  await loaded();
  expectNumberNowhere(client, router);
});

test.each(['a 401 elsewhere', 'sign-out'])('a reveal answered after %s shows nothing', async (end) => {
  const answer = held();
  on(`POST ${revealApi}`, answer.reply);
  const { client, router } = renderAt(path);
  await loaded();
  openReveal();
  sendReveal();
  await tick();

  if (end === 'sign-out') await signOut();
  else await signOutElsewhere(client);
  await answer.resolve(json({ phone }));
  await tick();

  expectNumberNowhere(client, router);
});

type Page = ReturnType<typeof renderAt>;
const endings: [string, (page: Page) => Promise<unknown>][] = [
  ['moving to another user and back', async ({ router }) => {
    await go(router, otherPath);
    await loaded(otherId);
    await go(router, path);
    await loaded();
  }],
  ['Hide', () => Promise.resolve(fireEvent.click(section('Phone').getByRole('button', { name: copy.reveal.hide })))],
  ['a 401', ({ client }) => signOutElsewhere(client)],
  ['sign-out', signOut],
  ['another staff member', async ({ client }) => {
    on('GET /admin/auth/me', json(me(all, otherStaffId)));
    await refetch(client, meKey);
    await loaded();
  }],
  ['a lost permission', async ({ client }) => {
    on('GET /admin/auth/me', json(me(all.filter((permission) => permission !== 'users.phone.reveal'))));
    await refetch(client, meKey);
    await waitFor(() => expect(main().queryByRole('region', { name: 'Phone' })).toBeNull());
  }],
  ['a refused user', async ({ client }) => {
    on(`GET ${detailApi}`, fail(403), json(user));
    await refetch(client, ['users']);
    await waitFor(() => expect(main().queryByRole('region', { name: 'Phone' })).toBeNull());
    // Allowed again: the number does not come back
    await refetch(client, ['users']);
    await loaded();
  }],
];

test.each(endings)('a shown number is gone after %s', async (_case, end) => {
  const page = renderAt(path);
  await loaded();
  await reveal();

  await end(page);
  await tick();

  expectNumberNowhere(page.client, page.router);
});

test('a shown number does not follow to a user already read', async () => {
  const { client, router } = await readOtherFirst();
  await reveal();

  await go(router, otherPath);

  expect(value(copy.userId).textContent).toBe(otherId);
  expectNumberNowhere(client, router);
});

test('searching for and revealing a number leaves it nowhere but the page', async () => {
  const { client, router } = renderAt('/users');
  lookUp(typed);
  await loaded();
  await reveal();
  await tick();

  fireEvent.click(section('Phone').getByRole('button', { name: copy.reveal.hide }));

  expectNumberNowhere(client, router);
});

test('while a number is shown it is in no cache, URL, storage or title', async () => {
  const { client, router } = renderAt(path);
  await loaded();
  await reveal();

  expect(JSON.stringify([
    client.getQueryCache().getAll().map((query) => [query.queryKey, query.state.data]),
    client.getMutationCache().getAll().map((mutation) => [mutation.state.variables, mutation.state.data]),
    router.state.location,
    { ...localStorage },
    { ...sessionStorage },
    document.title,
  ])).not.toMatch(fullNumber);
});

test('adds a note with a key, clears the field and reads the notes again', async () => {
  on(`POST ${notesApi}`, json(note, 201));
  on(`GET ${notesApi}`, json({ items: [], nextCursor: null }), json({ items: [note], nextCursor: null }));
  renderAt(path);
  await loaded();

  addNote('  Called about a fare  ');

  await waitFor(() => expect(section('Notes').getAllByRole('status').map((node) => node.textContent)).toContain(copy.notes.added));
  expect(posts(notesApi)).toEqual([
    { body: { body: 'Called about a fare' }, key: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown, csrf: 'staff-csrf-token' },
  ]);
  expect(noteField().value).toBe('');
  expect(section('Notes').getByText('Sokha')).toBeDefined();
});

test.each([['blank', '   '], ['1,001 characters', 'a'.repeat(1001)]])('sends no %s note', async (_case, text) => {
  renderAt(path);
  await loaded();

  addNote(text);

  const error = section('Notes').getByRole('alert');
  expect(error.textContent).toBe(copy.notes.invalid);
  expect(noteField().getAttribute('aria-invalid')).toBe('true');
  expect(noteField().getAttribute('aria-describedby')).toBe(error.id);
  expect(document.activeElement).toBe(noteField());
  await tick();
  expect(posts(notesApi)).toEqual([]);
});

test('keeps a note’s key only while the outcome of the same text is unknown, and keeps the draft', async () => {
  on(`POST ${notesApi}`, offline, fail(500), fail(500), fail(400), json(note, 201));
  renderAt(path);
  await loaded();

  const messages: string[] = [];
  for (const [index, text] of ['A', 'A', 'B', 'B', 'B'].entries()) {
    addNote(text);
    await waitFor(() => expect(posts(notesApi)).toHaveLength(index + 1));
    await waitFor(() => expect(blocked()).toBe(false));
    if (index < 4) {
      expect(noteField().value).toBe(text);
      messages.push(section('Notes').getByRole('alert').textContent);
    }
  }

  const { unknown } = copy.notes;
  expect(messages).toEqual([unknown, unknown, unknown, actionsCopy.errors.refused]);
  const keys = posts(notesApi).map((post) => post.key);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
  expect(keys[3]).toBe(keys[2]);
  expect(keys[4]).not.toBe(keys[3]);
});

test.each([[403, actionsCopy.errors.forbidden], [404, actionsCopy.errors.notFound]])(
  'words a note refused with %i and reads the notes again',
  async (status, message) => {
    on(`POST ${notesApi}`, fail(status));
    on('GET /admin/auth/me', json(me(all)));
    renderAt(path);
    await loaded();

    addNote('A');

    await waitFor(() => expect(section('Notes').getByRole('alert').textContent).toBe(message));
    expect(requested().filter((url) => url === notesApi)).toHaveLength(3);
    expect(requested().includes('/admin/auth/me')).toBe(status === 403);
  },
);

test('a double click adds one note, and it still blocks after leaving and coming back', async () => {
  const write = held();
  on(`POST ${notesApi}`, write.reply);
  const { router } = renderAt(path);
  await loaded();

  addNote('A');
  fireEvent.click(addButton());
  fireEvent.submit(noteField().form!);
  await tick();
  expect(posts(notesApi)).toHaveLength(1);

  await go(router, otherPath);
  await loaded(otherId);
  expect(blocked()).toBe(false);
  await go(router, path);
  await loaded();
  expect(blocked()).toBe(true);
  expect(noteField().readOnly).toBe(true);
  addNote('B');
  await tick();

  const reads = () => requested().filter((url) => url === notesApi).length;
  const before = reads();
  await write.resolve(json(note, 201));
  await waitFor(() => expect(blocked()).toBe(false));
  expect(reads()).toBeGreaterThan(before);
  expect(posts(notesApi)).toHaveLength(1);
});

test('two clicks before the next render add one note', async () => {
  on(`POST ${notesApi}`, held().reply);
  renderAt(path);
  await loaded();
  fireEvent.change(noteField(), { target: { value: 'A' } });

  const add = addButton();
  await act(() => {
    add.click();
    add.click();
    return Promise.resolve();
  });
  await tick();

  expect(posts(notesApi)).toHaveLength(1);
});

// A mounted page holds its last write, so only leaving it lets gcTime take effect
test.each(['after it is saved', 'while it is pending'])('a note’s text leaves the mutation cache of a page left %s', async (when) => {
  const text = 'Private remark';
  const write = held();
  on(`POST ${notesApi}`, write.reply);
  const { client, router } = renderAt(path);
  const cachedWrites = () => JSON.stringify(client.getMutationCache().getAll().map(({ state }) => [state.variables, state.data]));
  await loaded();
  addNote(text);
  await tick();
  expect(cachedWrites()).toContain(text);
  const saved = json({ ...note, body: text }, 201);

  if (when === 'after it is saved') {
    await write.resolve(saved);
    await waitFor(() => expect(blocked()).toBe(false));
    await go(router, '/users');
  } else {
    await go(router, '/users');
    await tick();
    await write.resolve(saved);
  }
  await tick();

  expect(cachedWrites()).not.toContain(text);
});

test('offline, a note is still attempted and says the outcome is unknown', async () => {
  on(`POST ${notesApi}`, offline);
  renderAt(path);
  await loaded();
  onlineManager.setOnline(false);
  try {
    addNote('A');

    await waitFor(() => expect(section('Notes').getByRole('alert').textContent).toBe(copy.notes.unknown));
    expect(posts(notesApi)).toHaveLength(1);
  } finally {
    onlineManager.setOnline(true);
  }
});
