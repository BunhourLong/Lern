import {
  RIDE_UPDATED_EVENT,
  type Me,
  type Receipt,
  type Ride,
  type RideHistoryItem,
} from '@lern/contracts';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { Alert, AppState, Platform } from 'react-native';
import type { TabSelectedEvent } from 'react-native-screens';
import { createCore, type Core } from '../boot/core';
import type { CaptureFiles } from '../services/capture-files.service';
import type { PushNative } from '../services/push.service';
import type { KeyValueStore, SecretStore } from '../services/storage.service';

const mockGlassState = { available: false };

jest.mock('expo-glass-effect', () => ({
  isLiquidGlassAvailable: () => mockGlassState.available,
  isGlassEffectAPIAvailable: () => false,
  GlassView: () => null,
}));

const mockClock = { now: 0 };
const mockHarness: {
  core?: Core;
  startApp?: () => () => void;
  getCurrentLocation?: () => Promise<{
    status: 'ok';
    point: { lat: number; lng: number };
  }>;
  requestLocationPermission?: () => Promise<'always'>;
  refreshLocationPermission?: () => void;
} = {};

jest.mock('expo', () => ({
  requireNativeModule: () => ({
    elapsed: () => mockClock.now,
    cycle: jest.fn(async () => 1),
    reveal: jest.fn(),
    invalidate: jest.fn(() => 1),
  }),
}));

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

jest.mock('../boot/app-core', () => ({
  get core() {
    return mockHarness.core;
  },
  startApp: () => mockHarness.startApp?.() ?? (() => {}),
  getCurrentLocation: () => mockHarness.getCurrentLocation!(),
  requestLocationPermission: () => mockHarness.requestLocationPermission!(),
  refreshLocationPermission: () => mockHarness.refreshLocationPermission!(),
}));

const BASE_URL = 'http://api.test';
const FIXED_NOW = Date.parse('2026-11-21T12:00:00.000Z');
const EARNINGS_PATH_DAY =
  'GET /drivers/me/earnings?by=day&from=2026-11-15&to=2026-11-21';

const userA: Me = {
  id: '00000000-0000-4000-8000-000000000001',
  phone: '+85512345678',
  roles: ['rider'],
};
const userB: Me = {
  id: '00000000-0000-4000-8000-000000000002',
  phone: '+85512345679',
  roles: ['rider'],
};

const pointA = { lat: 11.55, lng: 104.92 };
const pointB = { lat: 11.54, lng: 104.92 };
const khr = (amountMinor: number) => ({ amountMinor, currency: 'KHR' as const });
const appConfigFixture = {
  maintenance: false,
  ios: null,
  android: null,
  khrPerUsd: 4000,
};

function tokenPair(n: number) {
  return {
    accessToken: `access-${n}`,
    refreshToken: `r${String(n).padStart(42, '0')}`,
  };
}

function historyItem(
  id: string,
  options: {
    vehicleType?: RideHistoryItem['vehicleType'];
    status?: RideHistoryItem['status'];
    fare?: number;
    createdAt?: string;
  } = {},
): RideHistoryItem {
  return {
    id,
    status: options.status ?? 'completed',
    version: 3,
    vehicleType: options.vehicleType ?? 'remork',
    pickup: pointA,
    dropoff: pointB,
    fare: khr(options.fare ?? 5000),
    createdAt: options.createdAt ?? '2026-11-20T16:45:00.000Z',
  };
}

function receiptFor(
  rideId: string,
  vehicleType: Receipt['vehicleType'] = 'remork',
  driver: Receipt['driver'] = null,
  amountMinor = 5000,
  completedAt = '2026-11-20T17:00:00.000Z',
): Receipt {
  return {
    rideId,
    vehicleType,
    pickup: pointA,
    dropoff: pointB,
    completedAt,
    distanceM: 3449,
    durationS: 900,
    surgeBp: 10_000,
    lines: { trip: khr(amountMinor), surge: khr(0), bookingFee: khr(0) },
    total: khr(amountMinor),
    driver,
  };
}

type Reply = { status: number; body?: unknown };
type RequestInfo = {
  method: string;
  path: string;
  query?: string; // only GET /me/active-ride takes one
  body: unknown;
  headers: Record<string, string>;
};
type Handler = (request: RequestInfo) => Reply | Promise<Reply>;
type Routes = Record<string, Handler>;

function createServer(routes: Routes) {
  const calls: RequestInfo[] = [];
  const fetch = jest.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const [path, query] = url
      .replace(BASE_URL, '')
      .split(/(?<=^\/me\/active-ride)\?/);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body =
      typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const request = { method, path, query, body, headers };
    calls.push(request);
    const handler = routes[`${method} ${path}`];
    if (!handler) return response({ status: 404, body: { error: 'NOT_FOUND' } });
    return response(await handler(request));
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch, routes };
}

function response(reply: Reply) {
  return {
    status: reply.status,
    ok: reply.status >= 200 && reply.status < 300,
    text: async () =>
      reply.body === undefined ? '' : JSON.stringify(reply.body),
  };
}

type FakeSocket = {
  connected: boolean;
  on(event: string, handler: (...args: unknown[]) => unknown): FakeSocket;
  onAny(handler: (...args: unknown[]) => unknown): void;
  connect: () => void;
  disconnect: () => void;
  timeout: () => { emitWithAck: () => Promise<{ dropped: number }> };
  fire: (event: string, payload?: unknown) => void;
};

function createSockets() {
  const created: FakeSocket[] = [];
  const io = jest.fn(() => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let any: ((...args: unknown[]) => unknown) | undefined;
    const socket: FakeSocket = {
      connected: false,
      on: (event, handler) => {
        handlers.set(event, handler);
        return socket;
      },
      onAny: handler => {
        any = handler;
      },
      connect: () => {
        socket.connected = true;
        handlers.get('connect')?.();
      },
      disconnect: () => {
        const wasConnected = socket.connected;
        socket.connected = false;
        if (wasConnected) handlers.get('disconnect')?.('io client disconnect');
      },
      timeout: () => ({ emitWithAck: async () => ({ dropped: 0 }) }),
      fire: (event, payload) => {
        any?.(event, payload);
        handlers.get(event)?.(payload);
      },
    };
    created.push(socket);
    return socket;
  });
  return {
    io: io as unknown as Parameters<typeof createCore>[0]['io'],
    latest: () => {
      const socket = created.at(-1);
      if (!socket) throw new Error('No socket created');
      return socket;
    },
  };
}

function fakePushNative(): PushNative {
  return {
    platform: 'ios',
    locale: () => 'en',
    requestPermission: async () => false,
    getToken: async () => 'fcm-token',
    deleteToken: async () => undefined,
    onTokenRefresh: () => () => undefined,
    onMessage: () => () => undefined,
    onNotificationOpenedApp: () => () => undefined,
    getInitialNotification: async () => null,
  };
}

function memoryKv(): KeyValueStore {
  const values = new Map<string, string>();
  return {
    get: key => values.get(key),
    set: (key, value) => {
      values.set(key, value);
    },
    remove: key => {
      values.delete(key);
    },
  };
}

function memorySecret(initial?: string) {
  let value = initial;
  const store: SecretStore = {
    get: async () => value,
    set: async next => {
      value = next;
    },
    clear: async () => {
      value = undefined;
    },
  };
  return { store, value: () => value };
}

type MemorySecret = ReturnType<typeof memorySecret>;

const fakeHash = async (salt: string, pin: string) =>
  Array.from(`${salt}:${pin}`, c => c.charCodeAt(0).toString(16)).join('');

function deferredReply() {
  let resolve!: (reply: Reply) => void;
  let reject!: (reason: unknown) => void;
  let settled = false;
  const promise = new Promise<Reply>((done, fail) => {
    resolve = reply => {
      settled = true;
      done(reply);
    };
    reject = reason => {
      settled = true;
      fail(reason);
    };
  });
  return {
    promise,
    resolve,
    reject,
    settled: () => settled,
  };
}

type AppHarness = Awaited<ReturnType<typeof mountApp>>;

let bootErrors: unknown[] = [];

let loadedApp: typeof import('../../App').default | undefined;
function getApp() {
  loadedApp ??= require('../../App').default as typeof import('../../App').default;
  return loadedApp;
}

// No identity captures on this phone: these cases never take one
const noCaptures = (): CaptureFiles => ({
  readManifest: () => undefined,
  writeManifest: () => undefined,
  keep: () => undefined,
  size: () => 0,
  remove: () => undefined,
  discard: () => undefined,
  wipe: () => undefined,
  sweepCamera: () => undefined,
  upload: async () => ({ status: 204, text: '' }),
});

async function mountApp({
  routes,
  kv = memoryKv(),
  refreshToken = memorySecret(),
  pin = memorySecret(),
}: {
  routes: Routes;
  kv?: KeyValueStore;
  refreshToken?: MemorySecret;
  pin?: MemorySecret;
}) {
  const server = createServer(routes);
  const sockets = createSockets();
  const core = createCore({
    baseUrl: BASE_URL,
    fetch: server.fetch,
    io: sockets.io,
    kv,
    deviceLocale: () => 'en-US',
    refreshToken: refreshToken.store,
    pin: pin.store,
    pinHasher: { salt: () => 'salt', hash: fakeHash },
    elapsed: () => mockClock.now,
    push: fakePushNative(),
    appVersion: '1.0',
    captures: noCaptures(),
  });
  mockHarness.core = core;
  mockHarness.startApp = () => {
    core.boot().catch(error => {
      bootErrors.push(error);
    });
    return () => core.stopListeningForPush();
  };
  mockHarness.getCurrentLocation = async () => ({
    status: 'ok' as const,
    point: { lat: 11.57, lng: 104.93 },
  });
  mockHarness.requestLocationPermission = async () => 'always' as const;
  mockHarness.refreshLocationPermission = () => undefined;
  const App = getApp();
  const view = await render(<App />);
  return {
    core,
    view,
    server,
    sockets,
    kv,
    refreshToken,
    pin,
  };
}

function baseRoutes(extra: Routes = {}): Routes {
  return {
    'GET /app-config': () => ({ status: 200, body: appConfigFixture }),
    'POST /auth/otp/request': () => ({ status: 204 }),
    'POST /auth/otp/verify': () => ({ status: 200, body: tokenPair(1) }),
    'GET /me': () => ({ status: 200, body: userA }),
    'GET /me/active-ride': () => ({
      status: 200,
      body: { rider: null, driver: null, offer: null },
    }),
    ...extra,
  };
}

async function signInAs(phone: string, code = '123456') {
  await fireEvent.changeText(
    await screen.findByLabelText('Phone number'),
    phone,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Send code' }));
  await fireEvent.changeText(await screen.findByLabelText('Code'), code);
}

async function fireSocket(app: AppHarness, event: string, payload?: unknown) {
  await act(async () => {
    app.sockets.latest().fire(event, payload);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

const headerConfigs = () =>
  screen.container
    .queryAll(node => node.type === 'RNSScreenStackHeaderConfig')
    .map(header => header.props);
const lastHeaderBack = () =>
  screen.container
    .queryAll(
      node =>
        node.type === 'RNSScreen' &&
        typeof node.props.onHeaderBackButtonClicked === 'function',
    )
    .at(-1)!;
const historyList = () => screen.getByTestId('ride-history-list');
const reachHistoryEnd = () =>
  act(() => {
    historyList().props.onEndReached?.({ distanceFromEnd: 0 });
  });
const pullHistoryRefresh = () => {
  const control = historyList().props.refreshControl;
  return act(() => {
    control.props.onRefresh();
  });
};
const appLockSwitch = () => screen.getByRole('switch', { name: 'App lock' });

const nativeTabs = () =>
  screen.container.queryAll(node => node.type === 'RNSTabsScreenIOS');

function createTwoAccountRoutes() {
  const tokens = new Map<string, string>();
  const active = new Map<string, Ride>();
  const users: Record<string, Me> = {
    [userA.phone]: userA,
    [userB.phone]: userB,
  };
  const rideA = historyItem('00000000-0000-4000-8000-000000000051', {
    fare: 5000,
    createdAt: '2026-11-20T16:45:00.000Z',
  });
  const rideB = historyItem('00000000-0000-4000-8000-000000000052', {
    fare: 7000,
    createdAt: '2026-11-18T04:00:00.000Z',
  });
  const history: Record<string, RideHistoryItem[]> = {
    [userA.phone]: [rideA],
    [userB.phone]: [rideB],
  };
  const authorize = (request: RequestInfo) => {
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : undefined;
    return token ? tokens.get(token) : undefined;
  };
  let issued = 0;
  const routes: Routes = {
    'GET /app-config': () => ({ status: 200, body: appConfigFixture }),
    'POST /auth/otp/request': () => ({ status: 204 }),
    'POST /auth/otp/verify': request => {
      const phone = (request.body as { phone?: string }).phone ?? '';
      const user = users[phone];
      if (!user) return { status: 401, body: null };
      issued++;
      const pair = tokenPair(issued);
      tokens.set(pair.accessToken, phone);
      return { status: 200, body: pair };
    },
    'GET /me': request => {
      const phone = authorize(request);
      const user = phone ? users[phone] : undefined;
      return user
        ? { status: 200, body: user }
        : { status: 401, body: null };
    },
    'GET /me/active-ride': request => {
      const phone = authorize(request);
      if (!phone) return { status: 401, body: null };
      return {
        status: 200,
        body: { rider: active.get(phone) ?? null, driver: null, offer: null },
      };
    },
    'GET /rides?as=rider': request => {
      const phone = authorize(request);
      if (!phone) return { status: 401, body: null };
      return {
        status: 200,
        body: { items: history[phone] ?? [], nextCursor: null },
      };
    },
    'POST /auth/refresh': () => ({
      status: 401,
      body: { code: 'REFRESH_REUSED' },
    }),
    'POST /auth/logout': () => ({ status: 204 }),
  };
  for (const ride of [rideA, rideB]) {
    routes[`GET /rides/${ride.id}/receipt`] = request => {
      const phone = authorize(request);
      if (!phone) return { status: 401, body: null };
      return {
        status: 200,
        body:
          ride.id === rideB.id
            ? receiptFor(
                ride.id,
                'remork',
                null,
                7000,
                '2026-11-18T04:30:00.000Z',
              )
            : receiptFor(ride.id, 'remork', null, 5000),
      };
    };
  }
  return { routes, active, rideA, rideB };
}

const activeRiderTrip: Ride = {
  id: '00000000-0000-4000-8000-000000000061',
  status: 'driver_assigned',
  version: 1,
  vehicleType: 'remork',
  pickup: pointA,
  dropoff: pointB,
  fare: khr(5000),
};

const driverProfile = {
  vehicleType: 'remork' as const,
  plate: 'PP 1',
  verification: 'pending' as const,
  availability: 'offline' as const,
};

const originalAppState = AppState.currentState;

export function registerAppNavigationCases(tabKind: 'custom' | 'native') {
  mockGlassState.available = tabKind === 'native';
  describe(
    tabKind === 'custom'
      ? 'App navigation with custom JS tabs'
      : 'App navigation with native iOS 26 tabs',
    () => {
      const pressTab = (title: string) => {
        if (tabKind === 'custom')
          return fireEvent.press(screen.getByRole('tab', { name: title }));
        const [host] = screen.container.queryAll(
          node => node.type === 'RNSTabsHostIOS',
        );
        const tab = nativeTabs().find(node => node.props.title === title);
        if (!host || !tab) throw new Error(`Missing native tab ${title}`);
        return fireEvent(host, 'tabSelected', {
          nativeEvent: {
            selectedScreenKey: tab.props.screenKey,
            provenance: 1,
            actionOrigin: 'user',
            isRepeated: false,
            hasTriggeredSpecialEffect: false,
          } satisfies TabSelectedEvent,
        });
      };
      const tabTitles = () =>
        tabKind === 'native'
          ? nativeTabs().map(tab => tab.props.title)
          : screen.getAllByRole('tab').map(tab => tab.props.accessibilityLabel);
      const expectAccountBReceipt = async () => {
        await pressTab('Activity');
        await fireEvent.press(
          await screen.findByRole('button', { name: /7,000 ៛/ }),
        );
        expect(
          await screen.findByLabelText(/^Total, 7,000 ៛/),
        ).toBeOnTheScreen();
        expect(
          screen.queryByText('5,000 ៛', { includeHiddenElements: true }),
        ).toBeNull();
        expect(
          screen.queryByText('21 November 2026, 00:00', {
            includeHiddenElements: true,
          }),
        ).toBeNull();
      };

      beforeEach(() => {
        bootErrors = [];
        mockClock.now = 0;
        AppState.currentState = 'active';
        jest.replaceProperty(Platform, 'OS', 'ios');
        jest.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
      });

      afterEach(async () => {
        await cleanup();
        mockHarness.core = undefined;
        mockHarness.startApp = undefined;
        AppState.currentState = originalAppState;
        jest.restoreAllMocks();
        expect(bootErrors).toEqual([]);
      });

      test('books a ride, returns from the live map, opens the receipt and rates it', async () => {
        const quoteId = '00000000-0000-4000-8000-000000000021';
        const rideId = '00000000-0000-4000-8000-000000000031';
        const quote = {
          id: quoteId,
          vehicleType: 'moto' as const,
          distanceM: 1850,
          fare: khr(5000),
          expiresAt: '2026-11-21T12:05:00.000Z',
        };
        const bookedRide: Ride = {
          id: rideId,
          status: 'searching',
          version: 1,
          vehicleType: 'moto',
          pickup: pointA,
          dropoff: pointB,
          fare: khr(5000),
        };
        const completedHistory = historyItem(rideId, {
          vehicleType: 'moto',
        });
        let activeRider: Ride | null = null;
        let ratingAttempts = 0;
        const pendingRating = deferredReply();
        const routes = baseRoutes({
          'GET /me/active-ride': () => ({
            status: 200,
            body: { rider: activeRider, driver: null, offer: null },
          }),
          'POST /quotes': () => ({ status: 200, body: quote }),
          'POST /rides': () => {
            activeRider = bookedRide;
            return { status: 201, body: bookedRide };
          },
          'GET /rides?as=rider': () => ({
            status: 200,
            body: { items: [completedHistory], nextCursor: null },
          }),
          [`GET /rides/${rideId}/receipt`]: () => ({
            status: 200,
            body: receiptFor(rideId, 'moto'),
          }),
          [`POST /rides/${rideId}/rating`]: () => {
            ratingAttempts++;
            return ratingAttempts === 1
              ? pendingRating.promise
              : {
                  status: 201,
                  body: { rideId, stars: 1, comment: null },
                };
          },
        });
        const app = await mountApp({ routes });
        try {
          await signInAs(userA.phone);
          await screen.findByRole('header', { name: 'Rider home' });

          await fireEvent.press(
            screen.getByRole('button', { name: 'Central Market' }),
          );
          await fireSocket(app, 'connect');
          await waitFor(() =>
            expect(app.core.stores.connection.getState().connected).toBe(true),
          );
          await fireEvent.press(
            screen.getByRole('button', { name: 'Get fare quote' }),
          );
          await fireEvent.press(
            await screen.findByRole('button', { name: 'Book ride' }),
          );
          expect(
            app.server.calls.find(
              call => call.method === 'POST' && call.path === '/rides',
            )?.body,
          ).toEqual({ quoteId });
          await screen.findByRole('header', { name: 'Looking for a driver' });

          const assignedRide: Ride = {
            ...bookedRide,
            status: 'driver_assigned',
            version: 2,
          };
          activeRider = assignedRide;
          await fireSocket(app, RIDE_UPDATED_EVENT, assignedRide);
          await screen.findByRole('header', { name: 'Driver assigned' });

          await fireEvent.press(
            screen.getByRole('button', { name: 'Open live ride map' }),
          );
          expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();
          expect(headerConfigs()).toContainEqual(
            expect.objectContaining({
              title: 'Live ride map',
              backTitle: 'Back',
            }),
          );
          const finishedRide: Ride = {
            ...bookedRide,
            status: 'completed',
            version: 3,
          };
          activeRider = finishedRide;
          await fireSocket(app, RIDE_UPDATED_EVENT, finishedRide);
          await fireEvent.press(
            await screen.findByRole('button', { name: 'Back to ride' }),
          );
          await screen.findByRole('header', { name: 'Rider home' });
          expect(screen.queryByLabelText('Live ride map')).toBeNull();
          expect(
            screen.getByRole('button', { name: 'Book another ride' }),
          ).toBeOnTheScreen();

          await pressTab('Activity');
          await fireEvent.press(
            await screen.findByRole('button', {
              name: /Completed, Motorbike/,
            }),
          );
          expect(headerConfigs()).toContainEqual(
            expect.objectContaining({ title: 'Receipt', backTitle: 'Back' }),
          );
          expect(screen.getByText('21 November 2026, 00:00')).toBeOnTheScreen();

          await fireEvent(
            screen.getByRole('adjustable', { name: 'Rating' }),
            'accessibilityAction',
            { nativeEvent: { actionName: 'increment' } },
          );
          const sendRating = () =>
            screen.getByRole('button', { name: 'Send rating' });
          await act(async () => {
            await fireEvent.press(sendRating());
            await fireEvent.press(sendRating());
          });
          expect(ratingAttempts).toBe(1);
          expect(sendRating()).toBeBusy();
          expect(sendRating()).toBeDisabled();
          await act(async () => {
            pendingRating.resolve({ status: 500, body: null });
          });
          expect(
            await screen.findByText("Couldn't send your rating. Try again."),
          ).toBeOnTheScreen();
          expect(
            screen.getByRole('adjustable', { name: 'Rating' }),
          ).toBeOnTheScreen();
          expect(sendRating()).toBeEnabled();
          await fireEvent.press(sendRating());
          expect(
            await screen.findByText('Thanks for rating'),
          ).toBeOnTheScreen();
          expect(ratingAttempts).toBe(2);
          expect(
            screen.getByLabelText('Your rating: 1 of 5 stars'),
          ).toBeOnTheScreen();
          expect(screen.queryByRole('adjustable')).toBeNull();

          const paths = app.server.calls.map(
            call => `${call.method} ${call.path}`,
          );
          expect(paths).toEqual(
            expect.arrayContaining([
              'GET /app-config',
              'POST /auth/otp/request',
              'POST /auth/otp/verify',
              'GET /me',
              'GET /me/active-ride',
              'POST /quotes',
              'POST /rides',
              'GET /rides?as=rider',
              `GET /rides/${rideId}/receipt`,
              `POST /rides/${rideId}/rating`,
            ]),
          );
        } finally {
          if (!pendingRating.settled())
            pendingRating.resolve({ status: 500, body: null });
        }
      });

      test('switches the UI to Khmer and back to English from Account and persists the choice in kv', async () => {
        const rideId = '00000000-0000-4000-8000-000000000071';
        const routes = baseRoutes({
          'GET /rides?as=rider': () => ({
            status: 200,
            body: { items: [historyItem(rideId)], nextCursor: null },
          }),
          [`GET /rides/${rideId}/receipt`]: () => ({
            status: 200,
            body: receiptFor(rideId),
          }),
        });
        const app = await mountApp({ routes });
        await signInAs(userA.phone);
        await screen.findByRole('header', { name: 'Rider home' });

        await pressTab('Account');
        await fireEvent.press(screen.getByRole('radio', { name: 'ខ្មែរ' }));
        expect(tabTitles()).toEqual(['ទំព័រដើម', 'សកម្មភាព', 'គណនី']);
        expect(app.kv.get('language')).toBe('km');

        await pressTab('សកម្មភាព');
        await fireEvent.press(
          await screen.findByRole('button', { name: /5,000 ៛/ }),
        );
        expect(headerConfigs()).toContainEqual(
          expect.objectContaining({
            title: 'បង្កាន់ដៃ',
            backTitle: 'ត្រឡប់ក្រោយ',
          }),
        );
        await fireEvent(lastHeaderBack(), 'headerBackButtonClicked');

        await pressTab('គណនី');
        await fireEvent.press(screen.getByRole('radio', { name: 'English' }));
        expect(tabTitles()).toEqual(['Home', 'Activity', 'Account']);
        expect(app.kv.get('language')).toBe('en');

        await pressTab('Activity');
        await fireEvent.press(
          await screen.findByRole('button', { name: /Completed, Remork/ }),
        );
        expect(headerConfigs()).toContainEqual(
          expect.objectContaining({ title: 'Receipt', backTitle: 'Back' }),
        );
      });

      test('enrolls, locks, unlocks and turns off the app lock with the real pin lock', async () => {
        const app = await mountApp({ routes: baseRoutes() });
        await signInAs(userA.phone);
        await screen.findByRole('header', { name: 'Rider home' });

        await pressTab('Account');
        await fireEvent.press(appLockSwitch());
        expect(
          await screen.findByRole('header', { name: 'Set up app lock' }),
        ).toBeOnTheScreen();
        await fireEvent.changeText(
          screen.getByLabelText('6-digit PIN'),
          '123456',
        );
        await fireEvent.changeText(
          screen.getByLabelText('Confirm PIN'),
          '123456',
        );
        await fireEvent.press(screen.getByRole('button', { name: 'Save PIN' }));
        await waitFor(() => expect(appLockSwitch()).toBeChecked());
        expect(app.pin.value()).toBeDefined();
        expect(app.pin.value()).not.toContain('123456');
        expect(app.core.stores.security.getState()).toMatchObject({
          enabled: true,
          locked: false,
        });

        await act(() => {
          app.core.lock();
        });
        expect(
          await screen.findByRole('header', { name: 'App locked' }),
        ).toBeOnTheScreen();
        expect(
          screen.queryByRole('switch', { name: 'App lock' }),
        ).toBeNull();

        await fireEvent.changeText(
          screen.getByLabelText('6-digit PIN'),
          '000000',
        );
        await fireEvent.press(screen.getByRole('button', { name: 'Unlock' }));
        expect(
          await screen.findByText(
            'Could not unlock. Check your PIN and try again.',
          ),
        ).toBeOnTheScreen();
        expect(app.core.stores.security.getState()).toMatchObject({
          enabled: true,
          locked: true,
        });
        expect(screen.getByLabelText('6-digit PIN')).toHaveProp('value', '');

        await fireEvent.changeText(
          screen.getByLabelText('6-digit PIN'),
          '123456',
        );
        await fireEvent.press(screen.getByRole('button', { name: 'Unlock' }));
        await screen.findByRole('header', { name: 'Rider home' });
        expect(app.core.stores.security.getState()).toMatchObject({
          enabled: true,
          locked: false,
        });
        expect(app.pin.value()).toBeDefined();

        await pressTab('Account');
        expect(appLockSwitch()).toBeChecked();
        await fireEvent.press(appLockSwitch());
        expect(
          await screen.findByRole('header', { name: 'Turn off app lock' }),
        ).toBeOnTheScreen();
        await fireEvent.changeText(
          screen.getByLabelText('6-digit PIN'),
          '000000',
        );
        await fireEvent.press(screen.getByRole('button', { name: 'Turn off' }));
        expect(
          await screen.findByText(
            'Could not turn off app lock. Check your PIN and try again.',
          ),
        ).toBeOnTheScreen();
        expect(app.core.stores.security.getState().enabled).toBe(true);
        expect(app.pin.value()).toBeDefined();

        await fireEvent.changeText(
          screen.getByLabelText('6-digit PIN'),
          '123456',
        );
        await fireEvent.press(screen.getByRole('button', { name: 'Turn off' }));
        await waitFor(() => expect(appLockSwitch()).not.toBeChecked());
        expect(app.core.stores.security.getState()).toMatchObject({
          enabled: false,
          locked: false,
        });
        await waitFor(() => expect(app.pin.value()).toBeUndefined());
      });

      test('applies as a driver while the map is open and opens both Earnings history receipts', async () => {
        const driverRideId = '00000000-0000-4000-8000-000000000041';
        const riderRideId = '00000000-0000-4000-8000-000000000042';
        let applied = false;
        const routes = baseRoutes({
          'GET /me': () => ({
            status: 200,
            body: applied
              ? { ...userA, roles: ['rider', 'driver'] }
              : userA,
          }),
          'GET /me/active-ride': () => ({
            status: 200,
            body: { rider: activeRiderTrip, driver: null, offer: null },
          }),
          'POST /drivers/me': () => {
            applied = true;
            return { status: 201, body: driverProfile };
          },
          // Applying renews the token for its new role; same access token as the sign-in
          'POST /auth/refresh': () => ({ status: 200, body: tokenPair(1) }),
          'GET /drivers/me': () => ({ status: 200, body: driverProfile }),
          [EARNINGS_PATH_DAY]: () => ({
            status: 200,
            body: { buckets: [] },
          }),
          'GET /rides?as=driver': () => ({
            status: 200,
            body: { items: [historyItem(driverRideId)], nextCursor: null },
          }),
          'GET /rides?as=rider': () => ({
            status: 200,
            body: { items: [historyItem(riderRideId)], nextCursor: null },
          }),
          [`GET /rides/${driverRideId}/receipt`]: () => ({
            status: 200,
            body: receiptFor(driverRideId, 'remork', {
              commission: khr(850),
              earnings: khr(4150),
            }),
          }),
          [`GET /rides/${riderRideId}/receipt`]: () => ({
            status: 200,
            body: receiptFor(riderRideId),
          }),
        });
        const app = await mountApp({ routes });
        await signInAs(userA.phone);
        await screen.findByRole('header', { name: 'Rider home' });
        await fireSocket(app, 'connect');
        await waitFor(() =>
          expect(app.core.stores.activeRide.getState().rider?.id).toBe(
            activeRiderTrip.id,
          ),
        );
        await fireEvent.press(
          await screen.findByRole('button', { name: 'Open live ride map' }),
        );
        expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();

        await act(async () => {
          await app.core.becomeDriver({
            vehicleType: 'remork',
            plate: 'PP 1',
          });
        });
        await screen.findByRole('header', {
          name: 'Application under review',
        });
        expect(screen.queryByLabelText('Live ride map')).toBeNull();
        expect(
          headerConfigs().some(header => header.title === 'Live ride map'),
        ).toBe(false);
        expect(tabTitles()).toEqual(['Home', 'Earnings', 'Account']);
        const paths = app.server.calls.map(
          call => `${call.method} ${call.path}`,
        );
        const applyIndex = paths.indexOf('POST /drivers/me');
        expect(paths.slice(applyIndex, applyIndex + 4)).toEqual([
          'POST /drivers/me',
          'POST /auth/refresh',
          'GET /me',
          'GET /drivers/me',
        ]);
        expect(app.core.stores.session.getState().me?.roles).toEqual([
          'rider',
          'driver',
        ]);
        expect(app.core.stores.driverMode.getState()).toMatchObject({
          verification: 'pending',
          availability: 'offline',
        });

        await pressTab('Earnings');
        await screen.findByRole('button', { name: 'Your trips' });
        expect(
          screen.getByRole('button', { name: 'Your rides' }),
        ).toBeOnTheScreen();

        await fireEvent.press(
          screen.getByRole('button', { name: 'Your trips' }),
        );
        await fireEvent.press(
          await screen.findByRole('button', { name: /Completed, Remork/ }),
        );
        expect(await screen.findByText('4,150 ៛')).toBeOnTheScreen();
        await fireEvent(lastHeaderBack(), 'headerBackButtonClicked');
        await fireEvent(lastHeaderBack(), 'headerBackButtonClicked');

        await fireEvent.press(
          await screen.findByRole('button', { name: 'Your rides' }),
        );
        await fireEvent.press(
          await screen.findByRole('button', { name: /Completed, Remork/ }),
        );
        expect(
          await screen.findByLabelText(/^Total, 5,000 ៛/),
        ).toBeOnTheScreen();
      });

      test.each(['pull-to-refresh', 'tab-refocus'] as const)(
        'losing a page-two fetch during %s leaves the refreshed first page clean', async mechanism => {
          const pageTwo = deferredReply();
          let firstMode: 'page1' | 'refreshing' = 'page1';
          let refreshDeferred: ReturnType<typeof deferredReply> | undefined;
          let firstRequests = 0;
          let pageTwoRequests = 0;
          const routes = baseRoutes({
            'GET /rides?as=rider': () => {
              firstRequests++;
              if (firstMode === 'refreshing') {
                refreshDeferred = deferredReply();
                return refreshDeferred.promise;
              }
              return {
                status: 200,
                body: {
                  items: [
                    historyItem('00000000-0000-4000-8000-000000000081'),
                  ],
                  nextCursor: 'page-2',
                },
              };
            },
            'GET /rides?as=rider&cursor=page-2': () => {
              pageTwoRequests++;
              return pageTwo.promise;
            },
          });
          await mountApp({ routes });
          try {
            await signInAs(userA.phone);
            await screen.findByRole('header', { name: 'Rider home' });
            await pressTab('Activity');
            await screen.findByRole('button', {
              name: /Completed, Remork/,
            });
            await waitFor(() => {
              expect(firstRequests).toBe(tabKind === 'native' ? 2 : 1);
              expect(
                historyList().props.refreshControl.props.refreshing,
              ).toBe(false);
            });
            await reachHistoryEnd();
            await waitFor(() => expect(pageTwoRequests).toBe(1));
            expect(firstMode).toBe('page1');
            firstMode = 'refreshing';
            if (mechanism === 'pull-to-refresh') {
              await pullHistoryRefresh();
            } else {
              await pressTab('Home');
              await pressTab('Activity');
            }
            await waitFor(() => {
              expect(refreshDeferred).toBeDefined();
              expect(
                historyList().props.refreshControl.props.refreshing,
              ).toBe(true);
            });
            await act(async () => {
              if (mechanism === 'pull-to-refresh')
                pageTwo.resolve({ status: 500, body: null });
              else pageTwo.reject(new TypeError('Network request failed'));
            });
            expect(
              screen.queryByText('Could not load more rides.'),
            ).toBeNull();
            expect(screen.queryByText('Offline')).toBeNull();
            await act(async () => {
              refreshDeferred?.resolve({
                status: 200,
                body: {
                  items: [
                    historyItem('00000000-0000-4000-8000-000000000082', {
                      vehicleType: 'moto',
                      createdAt: '2026-11-20T16:59:00.000Z',
                    }),
                  ],
                  nextCursor: null,
                },
              });
            });
            expect(
              await screen.findByRole('button', {
                name: /Completed, Motorbike/,
              }),
            ).toBeOnTheScreen();
            expect(
              screen.queryByRole('button', { name: /Completed, Remork/ }),
            ).toBeNull();
            expect(
              screen.queryByText('Could not load more rides.'),
            ).toBeNull();
            expect(screen.queryByText('Offline')).toBeNull();
          } finally {
            if (!pageTwo.settled())
              pageTwo.resolve({ status: 500, body: null });
            if (refreshDeferred && !refreshDeferred.settled())
              refreshDeferred.resolve({
                status: 200,
                body: { items: [], nextCursor: null },
              });
          }
        },
      );

      test('a 401 refresh refusal signs out while a receipt is pending and ignores the late 200 receipt', async () => {
        const backend = createTwoAccountRoutes();
        const receiptGate = deferredReply();
        backend.routes[`GET /rides/${backend.rideA.id}/receipt`] = () =>
          receiptGate.promise;
        let activeRideStatus = 200;
        const initialActiveRide = backend.routes['GET /me/active-ride'];
        backend.routes['GET /me/active-ride'] = request =>
          activeRideStatus === 401
            ? { status: 401, body: null }
            : initialActiveRide(request);
        const app = await mountApp({ routes: backend.routes });
        try {
          await signInAs(userA.phone);
          await screen.findByRole('header', { name: 'Rider home' });
          backend.active.set(userA.phone, activeRiderTrip);
          await fireSocket(app, 'connect');
          await waitFor(() =>
            expect(app.core.stores.activeRide.getState().rider?.id).toBe(
              activeRiderTrip.id,
            ),
          );
          await act(async () => {
            await app.core.enableLock('123456');
          });
          await act(() => {
            app.core.stores.driverMode.setState({
              verification: 'pending',
              availability: 'offline',
              locationPermission: 'always',
            });
          });
          expect(app.core.stores.security.getState().enabled).toBe(true);
          expect(app.pin.value()).toBeDefined();
          expect(app.core.stores.driverMode.getState()).toMatchObject({
            verification: 'pending',
            availability: 'offline',
            locationPermission: 'always',
          });

          await pressTab('Activity');
          await fireEvent.press(
            await screen.findByRole('button', {
              name: /Completed, Remork/,
            }),
          );
          expect(await screen.findByText('Loading receipt…')).toBeOnTheScreen();
          expect(headerConfigs()).toContainEqual(
            expect.objectContaining({ title: 'Receipt', backTitle: 'Back' }),
          );

          activeRideStatus = 401;
          await fireSocket(app, 'connect');
          await screen.findByLabelText('Phone number');
          await waitFor(() => expect(app.pin.value()).toBeUndefined());
          expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(
            false,
          );
          expect(app.core.stores.session.getState().status).toBe('signed_out');
          expect(app.core.stores.security.getState().enabled).toBe(false);
          expect(app.core.stores.activeRide.getState().rider).toBeNull();
          expect(app.core.stores.driverMode.getState()).toMatchObject({
            availability: null,
            verification: null,
            locationPermission: null,
          });
          const paths = app.server.calls.map(
            call => `${call.method} ${call.path}`,
          );
          expect(paths).toContain('POST /auth/refresh');
          expect(paths).not.toContain('POST /auth/logout');

          await act(async () => {
            receiptGate.resolve({
              status: 200,
              body: receiptFor(backend.rideA.id, 'remork', null, 5000),
            });
          });
          expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
          expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
          expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(
            false,
          );

          await signInAs(userB.phone);
          await screen.findByRole('header', { name: 'Rider home' });
          expect(app.core.stores.session.getState().me?.id).toBe(userB.id);
          await expectAccountBReceipt();
        } finally {
          if (!receiptGate.settled())
            receiptGate.resolve({
              status: 200,
              body: receiptFor(backend.rideA.id, 'remork', null, 5000),
            });
        }
      });

      test('Account sign-out posts logout, wipes state and starts Account B cleanly', async () => {
        const alert = jest.spyOn(Alert, 'alert');
        const backend = createTwoAccountRoutes();
        const app = await mountApp({ routes: backend.routes });
        await signInAs(userA.phone);
        await screen.findByRole('header', { name: 'Rider home' });
        backend.active.set(userA.phone, activeRiderTrip);
        await fireSocket(app, 'connect');
        await waitFor(() =>
          expect(app.core.stores.activeRide.getState().rider?.id).toBe(
            activeRiderTrip.id,
          ),
        );
        await act(async () => {
          await app.core.enableLock('123456');
        });
        await act(() => {
          app.core.stores.driverMode.setState({
            verification: 'pending',
            availability: 'offline',
            locationPermission: 'always',
          });
        });
        expect(app.core.stores.security.getState().enabled).toBe(true);
        expect(app.pin.value()).toBeDefined();
        expect(app.core.stores.driverMode.getState()).toMatchObject({
          verification: 'pending',
          availability: 'offline',
          locationPermission: 'always',
        });

        await pressTab('Account');
        await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
        const buttons = alert.mock.lastCall?.[2] ?? [];
        const confirm = buttons.find(button => button.style === 'destructive');
        expect(confirm).toBeDefined();
        await act(async () => {
          confirm?.onPress?.();
        });
        await screen.findByLabelText('Phone number');
        await waitFor(() => expect(app.pin.value()).toBeUndefined());
        await waitFor(() =>
          expect(
            app.server.calls.some(
              call => call.method === 'POST' && call.path === '/auth/logout',
            ),
          ).toBe(true),
        );
        expect(app.core.stores.session.getState().status).toBe('signed_out');
        expect(app.core.stores.security.getState().enabled).toBe(false);
        expect(app.core.stores.activeRide.getState().rider).toBeNull();
        expect(app.core.stores.driverMode.getState()).toMatchObject({
          availability: null,
          verification: null,
          locationPermission: null,
        });

        await signInAs(userB.phone);
        await screen.findByRole('header', { name: 'Rider home' });
        expect(app.core.stores.session.getState().me?.id).toBe(userB.id);
        await expectAccountBReceipt();
      });
    },
  );
}
