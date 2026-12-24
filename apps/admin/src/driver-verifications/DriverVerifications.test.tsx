import {
  IDEMPOTENCY_KEY_HEADER,
  type AdminDriverVerificationDetail,
  type AdminPermission,
  type StaffMeResponse,
  type VerificationMediaSlot,
} from '@lern/contracts';
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { routes } from '../App';
import { meKey, setSession } from '../auth/api';
import { strings } from '../strings/strings';
import { verificationDetailKey, verificationQueueKey } from './api';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const attemptId = '123e4567-e89b-42d3-a456-42661417400a';
const otherId = '123e4567-e89b-42d3-a456-42661417400b';
const driverId = '123e4567-e89b-42d3-a456-42661417400c';
const csrf = 'staff-csrf-token';
const date = '2026-12-09T08:00:00.000Z';
const item = { id: attemptId, driverId, provider: 'manual' as const, createdAt: date };
const attempt: AdminDriverVerificationDetail = {
  ...item,
  status: 'submitted',
  livenessPrompt: { gesture: 'turn_left', digits: '4821' },
  licenceQrText: 'https://licence.example/\u202egpj.exe',
  expiresAt: date,
  decisionReason: null,
  decidedBy: null,
  decidedAt: null,
  driver: { userId: driverId, verification: 'pending' },
};
const approved = { ...attempt, status: 'approved', decidedBy: actorId, decidedAt: date, decisionReason: 'Checked' } satisfies AdminDriverVerificationDetail;
const refused = { ...approved, status: 'rejected', decisionReason: 'Photo is blurred', refusalReason: 'national_id_unclear' } satisfies AdminDriverVerificationDetail;
const queuePath = '/driver-verifications';
const detailPath = `${queuePath}/${attemptId}`;
const queueApi = '/admin' + queuePath;
const detailApi = '/admin' + detailPath;
const all: AdminPermission[] = ['drivers.verify', 'verification.media.view'];
const copy = strings.driverVerifications;
const slots: VerificationMediaSlot[] = ['national_id', 'driving_licence', 'selfie_video'];
const viewApi = (slot: VerificationMediaSlot, id = attemptId) => `${queueApi}/${id}/media/${slot}/view`;

type Reply = () => Response | Promise<Response>;
const replies = new Map<string, Reply[]>();
const fetchMock = vi.fn<typeof fetch>();
let grants = 0;

// Queued replies per "METHOD url"; the last one repeats
function on(key: string, ...queue: Reply[]) {
  replies.set(key, queue);
}
const json = (body: unknown) => () => Response.json(body);
const fail = (status: number) => () => new Response(null, { status });
const grant: Reply = () => Response.json({ url: `/admin/content?grant=${++grants}`, contentType: 'x/y', expiresAt: date });

beforeEach(() => {
  grants = 0;
  replies.clear();
  on(`GET ${detailApi}`, json(attempt));
  for (const slot of slots) on(`POST ${viewApi(slot)}`, grant);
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

function renderAt(path: string, permissions: AdminPermission[] = all) {
  const client = new QueryClient();
  client.setQueryData(meKey, {
    staff: { id: actorId, permissions, displayName: 'Staff', email: 'staff@lern.example', isSuperAdmin: false },
    csrfToken: csrf,
  });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return { client, router };
}

function calls(method: string, path?: string) {
  return fetchMock.mock.calls.filter(([url, init]) => init?.method === method && (!path || url === path));
}
const views = () => calls('POST').filter(([url]) => (url as string).endsWith('/view'));
const keyOf = ([, init]: Parameters<typeof fetch>) => new Headers(init?.headers).get(IDEMPOTENCY_KEY_HEADER);

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

const main = () => within(screen.getByRole('main'));
const queryButton = (name: string) => main().queryByRole('button', { name });
const figure = (name: string) => within(main().getByRole('figure', { name }));
const nationalId = () => main().queryByRole<HTMLImageElement>('img', { name: copy.alts.national_id });
const video = () => screen.getByRole('main').querySelector('video');

async function showCaptures() {
  fireEvent.click(await screen.findByRole('button', { name: 'Show captures' }));
  await screen.findByRole('img', { name: copy.alts.national_id });
  await screen.findByRole('img', { name: copy.alts.driving_licence });
  await waitFor(() => expect(video()).not.toBeNull());
}

function type(label: string, value: string) {
  const field = main().getByRole('textbox', { name: label });
  fireEvent.change(field, { target: { value } });
  return field;
}

const reasonSelect = () => main().getByRole<HTMLSelectElement>('combobox', { name: 'Reason shown to the driver' });
function choose(value: string) {
  fireEvent.change(reasonSelect(), { target: { value } });
}

test.each([queuePath, detailPath])('denies %s and hides the link without drivers.verify', (path) => {
  renderAt(path, ['verification.media.view', 'drivers.view']);

  expect(screen.getByRole('heading', { name: strings.forbidden.title })).toBeDefined();
  expect(within(screen.getByRole('navigation')).queryByRole('link', { name: 'Driver applications' })).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('lists applications in the served order and appends the next page', async () => {
  const later = { ...item, id: otherId, driverId: actorId, provider: 'didit' as const, createdAt: '2026-12-01T00:00:00.000Z' };
  const last = { ...item, id: driverId, driverId: otherId, provider: 'dev' as const };
  on(`GET ${queueApi}`, json({ items: [item, later], nextCursor: 'a_-b' }));
  on(`GET ${queueApi}?cursor=a_-b`, fail(500), json({ items: [last], nextCursor: null }));
  renderAt(queuePath);

  expect(screen.getByRole('status').textContent).toBe(copy.loadingList);
  const heading = screen.getByRole('heading', { name: 'Driver applications' });
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.title).toBe(strings.app.title('Driver applications'));
  expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Driver applications' }).getAttribute('href')).toBe(queuePath);

  const link = await screen.findByRole('link', { name: driverId });
  expect(link.getAttribute('href')).toBe(detailPath);
  expect(link.closest('tr')!.textContent).toContain('Staff review');
  expect(link.closest('tr')!.querySelector('time')!.dateTime).toBe(date);
  const order = () => within(main().getByRole('table')).getAllByRole('link').map((a) => a.textContent);
  expect(order()).toEqual([driverId, actorId]);
  expect(main().getByRole('region', { name: 'Driver applications' }).getAttribute('tabindex')).toBe('0');

  fireEvent.click(main().getByRole('button', { name: copy.loadMore }));
  expect((await screen.findByRole('alert')).textContent).toBe(copy.errors.generic);
  expect(order()).toEqual([driverId, actorId]);
  fireEvent.click(main().getByRole('button', { name: 'Try again' }));

  await screen.findByRole('link', { name: otherId });
  expect(order()).toEqual([driverId, actorId, otherId]);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(queryButton(copy.loadMore)).toBeNull();
  expect(calls('GET').map(([url]) => url)).toEqual([queueApi, `${queueApi}?cursor=a_-b`, `${queueApi}?cursor=a_-b`]);
});

test('says when no application is waiting', async () => {
  on(`GET ${queueApi}`, json({ items: [], nextCursor: null }));
  renderAt(queuePath);

  await screen.findByText('No applications are waiting.');
  expect(screen.getByRole('status').textContent).toBe('No applications are waiting.');
  expect(main().queryByRole('table')).toBeNull();
});

test.each([
  [403, copy.errors.forbiddenView],
  [500, copy.errors.generic],
])('shows an HTTP %i queue failure and retries', async (status, message) => {
  on(`GET ${queueApi}`, fail(status), json({ items: [item], nextCursor: null }));
  renderAt(queuePath);

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  fireEvent.click(main().getByRole('button', { name: 'Try again' }));
  await screen.findByRole('link', { name: driverId });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Driver applications' }));
});

test('rejects a malformed id before making a request', () => {
  renderAt(`${queuePath}/not-a-uuid`);

  expect(screen.getByRole('heading', { name: strings.notFound.title })).toBeDefined();
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([
  [403, copy.errors.forbiddenView],
  [404, copy.errors.notFound],
  [500, copy.errors.generic],
])('shows an HTTP %i first load failure and retries', async (status, message) => {
  on(`GET ${detailApi}`, fail(status), json(attempt));
  renderAt(detailPath);

  expect(screen.getByRole('heading', { name: 'Driver application' }).getAttribute('tabindex')).toBe('-1');
  expect((await screen.findByRole('alert')).textContent).toBe(message);
  fireEvent.click(main().getByRole('button', { name: 'Try again' }));
  await screen.findByText('Waiting for review');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Driver application' }));
});

test('shows the facts, the prompt and the inert licence QR text', async () => {
  renderAt(detailPath);

  await screen.findByText('Waiting for review');
  expect(document.title).toBe(strings.app.title('Driver application'));
  expect(main().getByRole('link', { name: copy.back }).getAttribute('href')).toBe(queuePath);
  for (const text of [driverId, 'Staff review', 'Pending', 'Turn head left', '4 8 2 1', ...copy.checklist]) {
    expect(main().getByText(text)).toBeDefined();
  }
  expect(main().getByRole('heading', { name: 'Licence QR text' })).toBeDefined();
  expect(main().getByText('Unverified — not opened automatically')).toBeDefined();
  const qr = main().getByText('https://licence.example/\\u{202e}gpj.exe');
  expect(qr.tagName).toBe('BDI');
  expect(qr.closest('a')).toBeNull();
  expect(screen.getByRole('main').textContent).not.toContain('\u202e');
  expect(main().getAllByRole('link')).toHaveLength(1);
});

test.each([
  ['with', ['drivers.verify', 'drivers.view'], `/drivers/${driverId}`],
  ['without', ['drivers.verify'], null],
] as [string, AdminPermission[], string | null][])('%s drivers.view the driver ID links to the driver page or is plain', async (_how, permissions, href) => {
  renderAt(detailPath, permissions);

  await screen.findByText('Waiting for review');
  expect(main().getByText(driverId).closest('a')?.getAttribute('href') ?? null).toBe(href);
});

test('says when no QR text was sent and shows who decided', async () => {
  on(`GET ${detailApi}`, json({ ...refused, licenceQrText: null }));
  renderAt(detailPath);

  await screen.findByText('Refused');
  expect(main().getByText('No QR text was sent.')).toBeDefined();
  expect(main().getByText(actorId)).toBeDefined();
  expect(main().getByText('Photo is blurred')).toBeDefined();
  expect(screen.getByRole('main').querySelectorAll('time')).toHaveLength(2);
});

test.each([
  ['pending_capture', 'Waiting for captures', false, false],
  ['submitted', 'Waiting for review', true, true],
  ['approved', 'Approved', false, false],
  ['rejected', 'Refused', true, false],
  ['expired', 'Expired', false, false],
] as const)('%s: captures and forms follow the status', async (status, label, captures, forms) => {
  on(`GET ${detailApi}`, json({ ...attempt, status }));
  renderAt(detailPath);

  await screen.findByText(label);
  expect(queryButton('Show captures') !== null).toBe(captures);
  expect(queryButton(copy.approve) !== null).toBe(forms);
  expect(queryButton(copy.refuse) !== null).toBe(forms);
});

test('asks for the three grants only on the click, once each with its own key', async () => {
  renderAt(detailPath);

  await screen.findByRole('button', { name: 'Show captures' });
  expect(main().getByText('Each capture you open is recorded in the audit log.')).toBeDefined();
  expect(views()).toHaveLength(0);

  await showCaptures();

  expect(document.activeElement).toBe(main().getByRole('heading', { name: copy.captures }));
  expect(views().map(([url]) => url)).toEqual(slots.map((slot) => viewApi(slot)));
  for (const [, init] of views()) {
    expect(init?.body).toBe('{}');
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe(csrf);
  }
  expect(new Set(views().map(keyOf)).size).toBe(3);
  expect(nationalId()!.getAttribute('src')).toBe('/admin/content?grant=1');
  expect(main().getByRole('img', { name: copy.alts.driving_licence }).getAttribute('src')).toBe('/admin/content?grant=2');
  expect(video()!.getAttribute('src')).toBe('/admin/content?grant=3');
  expect(video()!.getAttribute('aria-label')).toBe(copy.alts.selfie_video);
  expect(video()!.getAttribute('controlslist')).toBe('nodownload');
  expect(video()!.getAttribute('preload')).toBe('metadata');
  expect(video()!.hasAttribute('controls')).toBe(true);
  expect(video()!.hasAttribute('playsinline')).toBe(true);
  expect(video()!.hasAttribute('autoplay')).toBe(false);
});

test('a photo can be enlarged', async () => {
  renderAt(detailPath);
  await showCaptures();

  const enlarge = figure(copy.slots.national_id).getByRole('button', { name: 'Enlarge' });
  expect(enlarge.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(enlarge);
  expect(enlarge.getAttribute('aria-pressed')).toBe('true');
  expect(main().getByRole('figure', { name: copy.slots.national_id }).classList).toContain('is-large');
  expect(figure(copy.slots.selfie_video).queryByRole('button')).toBeNull();
});

test('without verification.media.view says so, asks for nothing and can still decide', async () => {
  on(`POST ${detailApi}/refuse`, json(refused));
  renderAt(detailPath, ['drivers.verify']);

  await screen.findByText('You do not have permission to view captures.');
  expect(queryButton('Show captures')).toBeNull();
  choose('national_id_unclear');
  type('Staff note (staff only)', 'Photo is blurred');
  on(`GET ${detailApi}`, json(refused));
  fireEvent.click(main().getByRole('button', { name: copy.refuse }));
  await screen.findByText(copy.success.refuse);
  expect(views()).toHaveLength(0);
});

test.each(['national_id', 'selfie_video'] as const)('a broken %s offers a new link and never asks by itself', async (slot) => {
  const next = deferredResponse();
  on(`POST ${viewApi(slot)}`, grant, () => next.promise);
  renderAt(detailPath);
  await showCaptures();
  const media = () => (slot === 'selfie_video' ? video() : nationalId());

  fireEvent.error(media()!);

  const tile = figure(copy.slots[slot]);
  expect(tile.getByRole('alert').textContent).toBe('This link has expired or the file could not be loaded.');
  expect(media()).toBeNull();
  expect(views()).toHaveLength(3);
  const button = tile.getByRole('button', { name: 'Get a new link' });
  await act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
    return Promise.resolve();
  });

  await waitFor(() => expect(tile.getByRole('status').textContent).toBe(copy.loadingCapture));
  expect(tile.queryByRole('button', { name: 'Get a new link' })).toBeNull();
  expect(document.activeElement).toBe(main().getByRole('figure', { name: copy.slots[slot] }));
  expect(media()).toBeNull();
  expect(views()).toHaveLength(4);
  const [first, again] = views().filter(([url]) => url === viewApi(slot));
  expect(keyOf(again)).not.toBe(keyOf(first));

  next.resolve(Response.json({ url: '/admin/content?grant=new', contentType: 'x/y', expiresAt: date }));
  await waitFor(() => expect(media()?.getAttribute('src')).toBe('/admin/content?grant=new'));
  expect(tile.queryByRole('alert')).toBeNull();
});

test.each([
  [410, 'This capture has been deleted.', false],
  [403, 'You do not have permission to view this capture, or this is your own driver account.', false],
  [409, 'The driver has not submitted this capture.', false],
  [404, 'Could not get a link. Try again.', true],
  [503, 'Could not get a link. Try again.', true],
])('a link refused with HTTP %i leaves the other tiles working', async (status, message, retry) => {
  on(`POST ${viewApi('driving_licence')}`, fail(status), grant);
  renderAt(detailPath);
  fireEvent.click(await screen.findByRole('button', { name: 'Show captures' }));

  await screen.findByRole('img', { name: copy.alts.national_id });
  const tile = figure(copy.slots.driving_licence);
  await waitFor(() => expect(tile.getByRole('alert').textContent).toBe(message));
  await waitFor(() => expect(video()).not.toBeNull());
  expect(tile.queryByRole('img')).toBeNull();
  const button = tile.queryByRole('button', { name: 'Try again' });
  expect(button !== null).toBe(retry);
  if (button) {
    fireEvent.click(button);
    await screen.findByRole('img', { name: copy.alts.driving_licence });
    expect(views()).toHaveLength(4);
  }
});

test('a failed new link does not draw the old one again', async () => {
  on(`POST ${viewApi('national_id')}`, grant, fail(410));
  renderAt(detailPath);
  await showCaptures();

  fireEvent.error(nationalId()!);
  fireEvent.click(figure(copy.slots.national_id).getByRole('button', { name: 'Get a new link' }));

  await screen.findByText('This capture has been deleted.');
  expect(nationalId()).toBeNull();
});

test('approving asks first, drops the captures and moves focus to the heading', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const response = deferredResponse();
  on(`POST ${detailApi}/approve`, () => response.promise);
  const { client } = renderAt(detailPath);
  client.setQueryData(verificationQueueKey, { pages: [], pageParams: [] });
  await showCaptures();
  type('Note (optional, staff only)', '  Checked  ');
  const approve = main().getByRole<HTMLButtonElement>('button', { name: copy.approve });

  fireEvent.click(approve);
  expect(confirm).toHaveBeenCalledExactlyOnceWith('Approve this driver? The captures are deleted and this can\'t be undone.');
  expect(calls('POST', `${detailApi}/approve`)).toHaveLength(0);

  await act(() => {
    fireEvent.click(approve);
    fireEvent.click(approve);
    return Promise.resolve();
  });
  await waitFor(() => expect(approve.disabled).toBe(true));
  expect(main().getByRole<HTMLButtonElement>('button', { name: copy.refuse }).disabled).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(calls('POST', `${detailApi}/approve`)).toHaveLength(1);
  expect(calls('POST', `${detailApi}/approve`)[0][1]?.body).toBe('{"reason":"Checked"}');
  expect(keyOf(calls('POST', `${detailApi}/approve`)[0])).toBeTruthy();

  on(`GET ${detailApi}`, json(approved));
  response.resolve(Response.json(approved));
  await screen.findByText(copy.success.approve);

  expect(screen.getByRole('main').querySelector('img, video')).toBeNull();
  expect(queryButton(copy.approve)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Driver application' }));
  expect(calls('GET', detailApi)).toHaveLength(2);
  expect(client.getQueryState(verificationQueueKey)?.isInvalidated).toBe(true);
  expect(views()).toHaveLength(3);
});

test('approves without a note when it is blank', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  on(`GET ${detailApi}`, json(attempt), json(approved));
  on(`POST ${detailApi}/approve`, json(approved));
  renderAt(detailPath);
  await screen.findByText('Waiting for review');

  type('Note (optional, staff only)', '   ');
  fireEvent.click(main().getByRole('button', { name: copy.approve }));

  await screen.findByText(copy.success.approve);
  expect(calls('POST', `${detailApi}/approve`)[0][1]?.body).toBe('{}');
});

test('a refusal needs a reason, then keeps the captures', async () => {
  on(`POST ${detailApi}/refuse`, json(refused));
  renderAt(detailPath);
  await showCaptures();
  choose('selfie_unclear');
  const field = type('Staff note (staff only)', '   ');
  const refuse = main().getByRole('button', { name: copy.refuse });

  fireEvent.click(refuse);

  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe(copy.invalidReason);
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(field.getAttribute('aria-describedby')).toBe(alert.id);
  expect(document.activeElement).toBe(field);
  expect(calls('POST', `${detailApi}/refuse`)).toHaveLength(0);

  type('Staff note (staff only)', ' Photo is blurred ');
  on(`GET ${detailApi}`, json(refused));
  fireEvent.click(refuse);

  await screen.findByText(copy.success.refuse);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(calls('POST', `${detailApi}/refuse`)[0][1]?.body).toBe('{"reason":"Photo is blurred","refusalReason":"selfie_unclear"}');
  expect(nationalId()).not.toBeNull();
  expect(video()).not.toBeNull();
  expect(queryButton(copy.refuse)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Driver application' }));
  expect(views()).toHaveLength(3);
});

test('a refusal needs the reason the driver will see, picked from the list', async () => {
  on(`POST ${detailApi}/refuse`, json(refused));
  renderAt(detailPath);
  await screen.findByText('Waiting for review');
  const select = reasonSelect();
  expect([select.required, select.value]).toEqual([true, '']);
  expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([
    ['', 'Choose a reason'],
    ['national_id_unclear', 'National ID is unclear'],
    ['driving_licence_unclear', 'Driving licence is unclear'],
    ['document_expired', 'A document has expired'],
    ['document_not_accepted', 'A document is not accepted'],
    ['selfie_unclear', 'Selfie video is unclear'],
    ['selfie_prompt_missed', 'Selfie video misses the gesture or digits'],
    ['other', 'Other'],
  ]);
  type('Staff note (staff only)', 'Photo is blurred');

  fireEvent.click(main().getByRole('button', { name: copy.refuse }));

  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe('Choose the reason the driver will see.');
  expect(select.getAttribute('aria-invalid')).toBe('true');
  expect(select.getAttribute('aria-describedby')).toBe(alert.id);
  expect(document.activeElement).toBe(select);
  expect(main().getByRole('textbox', { name: 'Staff note (staff only)' }).getAttribute('aria-invalid')).toBe('false');
  expect(calls('POST', `${detailApi}/refuse`)).toHaveLength(0);

  choose('document_expired');
  on(`GET ${detailApi}`, json(refused));
  fireEvent.click(main().getByRole('button', { name: copy.refuse }));

  await screen.findByText(copy.success.refuse);
  expect(calls('POST', `${detailApi}/refuse`)[0][1]?.body).toBe('{"reason":"Photo is blurred","refusalReason":"document_expired"}');
});

const fact = (term: string) => main().queryByText(term, { selector: 'dt' })?.nextElementSibling?.textContent;

test.each([
  ['a refusal', refused, 'National ID is unclear'],
  ['a refusal from before reasons existed', { ...refused, refusalReason: null }, 'Other'],
  ['an approval', { ...approved, decisionReason: null }, undefined],
])("shows the driver's reason and the staff note of %s", async (_, decided, shown) => {
  on(`GET ${detailApi}`, json(decided));
  renderAt(detailPath);
  await screen.findByText(decided.status === 'rejected' ? 'Refused' : 'Approved');

  expect(fact('Reason shown to the driver')).toBe(shown);
  expect(fact('Staff note')).toBe(decided.decisionReason ?? 'None');
});

test.each([
  [403, 'You do not have permission to decide this, or this is your own driver account.'],
  [404, copy.errors.notFound],
  [409, "This application or the driver's account has changed, so nothing was saved. Check the details below."],
  [500, copy.errors.generic],
])('a decision that fails with HTTP %i stays reported after the refetch', async (status, message) => {
  const refreshed = status === 409 ? approved : attempt;
  on(`GET ${detailApi}`, json(attempt), json(refreshed));
  on(`POST ${detailApi}/refuse`, fail(status));
  const { client } = renderAt(detailPath);
  client.setQueryData(verificationQueueKey, { pages: [], pageParams: [] });
  await screen.findByText('Waiting for review');

  choose('national_id_unclear');
  type('Staff note (staff only)', 'Photo is blurred');
  fireEvent.click(main().getByRole('button', { name: copy.refuse }));

  await waitFor(() => expect(calls('GET', detailApi)).toHaveLength(2));
  await screen.findByText(status === 409 ? 'Approved' : 'Waiting for review');
  expect(screen.getByRole('alert').textContent).toBe(message);
  expect(screen.queryByText(copy.success.refuse)).toBeNull();
  expect(client.getQueryState(verificationQueueKey)?.isInvalidated).toBe(true);
  expect(queryButton(copy.refuse) === null).toBe(status === 409);
});

test('a failed refetch hides captures and forms, and recovery asks for no link by itself', async () => {
  on(`GET ${detailApi}`, json(attempt), fail(500), json(attempt));
  const { client } = renderAt(detailPath);
  await showCaptures();

  await act(() => client.invalidateQueries({ queryKey: verificationDetailKey(attemptId) }));

  expect((await screen.findByRole('alert')).textContent).toBe(copy.errors.generic);
  expect(screen.getByRole('main').querySelector('img, video')).toBeNull();
  expect(queryButton(copy.approve)).toBeNull();
  expect(queryButton('Show captures')).toBeNull();

  fireEvent.click(main().getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Show captures' });
  expect(views()).toHaveLength(3);
});

test('another application starts with its captures hidden and its forms empty', async () => {
  const other = { ...attempt, id: otherId };
  on(`GET ${queueApi}/${otherId}`, json(other));
  const { client, router } = renderAt(detailPath);
  await showCaptures();
  type('Staff note (staff only)', 'Half typed');
  // Already cached: no loading state in between that would reset the page by itself
  client.setQueryData(verificationDetailKey(otherId), other);

  await act(() => router.navigate(`${queuePath}/${otherId}`));

  expect(main().getByRole<HTMLTextAreaElement>('textbox', { name: 'Staff note (staff only)' }).value).toBe('');
  expect(queryButton('Show captures')).not.toBeNull();
  expect(screen.getByRole('main').querySelector('img, video')).toBeNull();
  expect(views()).toHaveLength(3);
});

test('a media permission that is taken away and given back asks for no link by itself', async () => {
  const { client } = renderAt(detailPath);
  await showCaptures();
  const session = client.getQueryData<StaffMeResponse>(meKey)!;
  const permit = (permissions: AdminPermission[]) =>
    act(() => { client.setQueryData(meKey, { ...session, staff: { ...session.staff, permissions } }); });

  permit(['drivers.verify']);
  await screen.findByText(copy.noMediaPermission);
  expect(screen.getByRole('main').querySelector('img, video')).toBeNull();

  permit(all);
  await screen.findByRole('button', { name: 'Show captures' });
  expect(views()).toHaveLength(3);
});

test('a grant is not kept after leaving the page', async () => {
  on(`GET ${queueApi}`, json({ items: [item], nextCursor: null }));
  renderAt(detailPath);
  await showCaptures();

  fireEvent.click(main().getByRole('link', { name: copy.back }));
  fireEvent.click(await screen.findByRole('link', { name: driverId }));
  await showCaptures();

  expect(views()).toHaveLength(6);
  const drawn = [...screen.getByRole('main').querySelectorAll('img, video')].map((media) => media.getAttribute('src'));
  expect(drawn).toEqual([4, 5, 6].map((n) => `/admin/content?grant=${n}`));
});

test('window focus and reconnect ask for no new link', async () => {
  const { client } = renderAt(detailPath);
  on('GET /admin/auth/me', json(client.getQueryData(meKey)));
  await showCaptures();
  try {
    await act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      return Promise.resolve();
    });
    // The detail did refetch, so the event fired
    await waitFor(() => expect(calls('GET', detailApi)).toHaveLength(2));
    expect(views()).toHaveLength(3);

    await act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      return Promise.resolve();
    });
    await waitFor(() => expect(calls('GET', detailApi)).toHaveLength(3));
    expect(views()).toHaveLength(3);
    expect(nationalId()!.getAttribute('src')).toBe('/admin/content?grant=1');
  } finally {
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  }
});

async function signOut() {
  on('POST /admin/auth/logout', fail(204));
  on('GET /admin/auth/me', fail(401));
  fireEvent.click(screen.getByRole('button', { name: strings.auth.logout.action }));
  await screen.findByRole('heading', { name: 'Sign in' });
}

test('sign-out leaves no application or grant in the cache', async () => {
  const { client } = renderAt(detailPath);
  await showCaptures();
  expect(client.getQueryCache().findAll({ queryKey: ['driver-verifications'] })).toHaveLength(4);

  await signOut();

  expect(client.getQueryCache().findAll({ queryKey: ['driver-verifications'] })).toEqual([]);
});

test('a 401 on a link goes to sign-in and leaves nothing in the cache', async () => {
  for (const slot of slots) on(`POST ${viewApi(slot)}`, fail(401));
  const { client } = renderAt(detailPath);

  fireEvent.click(await screen.findByRole('button', { name: 'Show captures' }));

  await screen.findByRole('heading', { name: 'Sign in' });
  expect(client.getQueryCache().findAll({ queryKey: ['driver-verifications'] })).toEqual([]);
  expect(views()).toHaveLength(3);
});

test.each(['sign-out', 'staff switch'])('a decision that answers after a %s leaves the new session alone', async (how) => {
  const response = deferredResponse();
  on(`POST ${detailApi}/refuse`, () => response.promise);
  const { client } = renderAt(detailPath);
  await screen.findByText('Waiting for review');
  choose('national_id_unclear');
  type('Staff note (staff only)', 'Photo is blurred');
  fireEvent.click(main().getByRole('button', { name: copy.refuse }));
  await waitFor(() => expect(calls('POST', `${detailApi}/refuse`)).toHaveLength(1));
  const mutation = client.getMutationCache().getAll()[0];

  if (how === 'sign-out') await signOut();
  else {
    await act(() => setSession(client, {
      staff: { id: otherId, permissions: [], displayName: 'Other', email: 'other@lern.example', isSuperAdmin: false },
      csrfToken: 'other-token',
    }));
  }
  client.setQueryData(verificationQueueKey, { pages: [], pageParams: [] });
  response.resolve(Response.json(refused));
  await waitFor(() => expect(mutation.state.status).toBe('success'));

  expect(client.getQueryData(verificationDetailKey(attemptId))).toBeUndefined();
  expect(client.getQueryState(verificationQueueKey)?.isInvalidated).toBe(false);
});
