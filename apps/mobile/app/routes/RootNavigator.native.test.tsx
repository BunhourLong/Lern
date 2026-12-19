import type {
  Me,
  Receipt,
  Ride,
  RideHistoryItem,
  RideHistoryPage,
} from '@lern/contracts';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { Alert, Platform, Text } from 'react-native';
import type { TabSelectedEvent } from 'react-native-screens';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { NotificationTarget } from '../boot/core';
import { LanguageContext } from '../i18n';
import { ApiError } from '../services/api.service';
import type { PinCheck } from '../services/pin-lock.service';
import { createActiveRideStore } from '../stores/active-ride.store';
import { createAppConfigStore } from '../stores/app-config.store';
import { createConnectionStore } from '../stores/connection.store';
import { createDriverModeStore } from '../stores/driver-mode.store';
import { createLanguageStore } from '../stores/language.store';
import { createSecurityStore } from '../stores/security.store';
import { createSessionStore } from '../stores/session.store';
import { RootNavigator } from './RootNavigator';

jest.mock('expo-glass-effect', () => ({
  isLiquidGlassAvailable: () => true,
  isGlassEffectAPIAvailable: () => false,
}));

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

const runtime = globalThis as typeof globalThis & { __DEV__: boolean };

afterEach(() => jest.restoreAllMocks());

function renderRiderTabs(
  debug: ReactNode = null,
  roles: ('rider' | 'driver')[] = ['rider'],
  earnings = jest.fn(async () => ({ buckets: [] })),
  rideHistory = jest.fn(async () => ({ items: [], nextCursor: null })),
) {
  const session = createSessionStore();
  const appConfig = createAppConfigStore();
  const notification = createStore<NotificationTarget | null>()(() => null);
  session.getState().signedIn({ id: 'u-1', phone: '+85512345678', roles });
  appConfig.getState().setGate({ status: 'ok' });
  return render(
    <RootNavigator
      core={{
        stores: {
          session,
          appConfig,
          notification,
          driverMode: createDriverModeStore(),
          connection: createConnectionStore(),
          activeRide: createActiveRideStore(),
          security: createSecurityStore(),
          language: createLanguageStore(
            { get: () => undefined, set: () => {}, remove: () => {} },
            () => 'en-US',
          ),
        },
        api: {
          requestOtp: jest.fn(),
          quote: jest.fn(),
          rideHistory,
          earnings,
          receipt: jest.fn(),
          rate: jest.fn(),
        },
        book: jest.fn(),
        signIn: jest.fn(),
        setOnline: jest.fn(),
        refreshAvailability: jest.fn(),
        accept: jest.fn(),
        decline: jest.fn(),
        step: jest.fn(),
        cancel: jest.fn(),
        queue: {
          pending: () => ({ steps: [], points: 0 }),
          subscribeSteps: () => () => {},
        },
        becomeDriver: jest.fn(),
        enableLock: jest.fn(),
        disableLock: jest.fn(),
        unlock: jest.fn(),
        interruptPinCheck: jest.fn(),
        signOut: jest.fn(),
        pinWaitMs: () => 0,
      }}
      requestLocationPermission={jest.fn()}
      getCurrentLocation={jest.fn()}
      refreshLocationPermission={jest.fn()}
      debug={debug}
    />,
  );
}

test('passes rider titles and image icons to the native iOS tabs', async () => {
  await renderRiderTabs();

  const tabs = screen.container.queryAll(
    node => node.type === 'RNSTabsScreenIOS',
  );
  expect(tabs.map(tab => tab.props)).toMatchObject([
    {
      title: 'Home',
      iconType: 'image',
      iconImageRenderingMode: 'template',
      iconImageSource: require('../assets/icons/home.png'),
    },
    {
      title: 'Activity',
      iconType: 'image',
      iconImageRenderingMode: 'template',
      iconImageSource: require('../assets/icons/activity.png'),
    },
    {
      title: 'Account',
      iconType: 'image',
      iconImageRenderingMode: 'template',
      iconImageSource: require('../assets/icons/account.png'),
    },
  ]);
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
});

test('opens the root Debug screen from native Home in development', async () => {
  jest.replaceProperty(runtime, '__DEV__', true);
  await renderRiderTabs(<Text accessibilityRole="header">Debug tools</Text>);

  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  await fireEvent.press(screen.getByRole('button', { name: 'Debug' }));
  expect(screen.getByRole('header', { name: 'Debug tools' })).toBeOnTheScreen();
});

test('opens Activity when the native tabs host reports its selection', async () => {
  await renderRiderTabs();

  const [host] = screen.container.queryAll(
    node => node.type === 'RNSTabsHostIOS',
  );
  const [activity] = screen.container.queryAll(
    node => node.type === 'RNSTabsScreenIOS' && node.props.title === 'Activity',
  );
  const selection: TabSelectedEvent = {
    selectedScreenKey: activity.props.screenKey,
    provenance: 1,
    actionOrigin: 'user',
    isRepeated: false,
    hasTriggeredSpecialEffect: false,
  };

  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByRole('header', { name: 'Activity' })).toBeNull();

  await fireEvent(host, 'tabSelected', { nativeEvent: selection });

  expect(screen.getByRole('header', { name: 'Activity' })).toBeOnTheScreen();
  expect(screen.getByText('No rides yet')).toBeOnTheScreen();
  expect(screen.queryByRole('header', { name: 'Rider home' })).toBeNull();
});

test('opens driver Earnings when the native tabs host reports its selection', async () => {
  const earnings = jest.fn(async () => ({ buckets: [] }));
  await renderRiderTabs(null, ['driver'], earnings);

  const [host] = screen.container.queryAll(
    node => node.type === 'RNSTabsHostIOS',
  );
  const tabs = screen.container.queryAll(
    node => node.type === 'RNSTabsScreenIOS',
  );
  expect(tabs.map(tab => tab.props.title)).toEqual([
    'Home',
    'Earnings',
    'Account',
  ]);

  await fireEvent(host, 'tabSelected', {
    nativeEvent: {
      selectedScreenKey: tabs[1].props.screenKey,
      provenance: 1,
      actionOrigin: 'user',
      isRepeated: false,
      hasTriggeredSpecialEffect: false,
    } satisfies TabSelectedEvent,
  });

  expect(earnings).toHaveBeenCalledWith(expect.objectContaining({ by: 'day' }));
  expect(screen.getByRole('button', { name: 'Your trips' })).toBeOnTheScreen();
});

test.each([
  { roles: ['rider' as const], middle: 'Activity' },
  { roles: ['driver' as const], middle: 'Earnings' },
])(
  'reloads native $middle each time the user returns to its tab',
  async ({ roles, middle }) => {
    const earnings = jest.fn(async () => ({ buckets: [] }));
    const rideHistory = jest.fn(async () => ({ items: [], nextCursor: null }));
    await renderRiderTabs(null, roles, earnings, rideHistory);
    const [host] = screen.container.queryAll(
      node => node.type === 'RNSTabsHostIOS',
    );
    const select = (title: string) => {
      const [tab] = screen.container.queryAll(
        node => node.type === 'RNSTabsScreenIOS' && node.props.title === title,
      );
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
    const load = () => (middle === 'Earnings' ? earnings : rideHistory);

    // Native tabs mount every tab at launch, so the first visit is a refocus too.
    expect(load()).toHaveBeenCalledTimes(1);
    await select(middle);
    expect(load()).toHaveBeenCalledTimes(2);
    await select('Home');
    await select(middle);
    expect(load()).toHaveBeenCalledTimes(3);
  },
);

const pointA = { lat: 11.55, lng: 104.92 };
const pointB = { lat: 11.54, lng: 104.92 };
const khr = (amountMinor: number) => ({ amountMinor, currency: 'KHR' as const });
const historyItem = (
  id: string,
  options: {
    vehicleType?: RideHistoryItem['vehicleType'];
    status?: RideHistoryItem['status'];
    fare?: number;
    createdAt?: string;
  } = {},
): RideHistoryItem => ({
  id,
  status: options.status ?? 'completed',
  version: 3,
  vehicleType: options.vehicleType ?? 'remork',
  pickup: pointA,
  dropoff: pointB,
  fare: khr(options.fare ?? 5000),
  createdAt: options.createdAt ?? '2026-11-20T16:45:00.000Z',
});
const receiptFor = (
  rideId: string,
  driver: Receipt['driver'] = null,
): Receipt => ({
  rideId,
  vehicleType: 'remork',
  pickup: pointA,
  dropoff: pointB,
  completedAt: '2026-11-20T17:00:00.000Z',
  distanceM: 3449,
  durationS: 900,
  surgeBp: 10_000,
  lines: { trip: khr(5000), surge: khr(0), bookingFee: khr(0) },
  total: khr(5000),
  driver,
});
const riderTrip: Ride = {
  id: '00000000-0000-4000-8000-000000000011',
  status: 'driver_assigned',
  version: 1,
  vehicleType: 'remork',
  pickup: pointA,
  dropoff: pointB,
  fare: khr(12_000),
};
const nativeTabs = () =>
  screen.container.queryAll(node => node.type === 'RNSTabsScreenIOS');
const selectNativeTab = (title: string) => {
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
const appLockSwitch = () => screen.getByRole('switch', { name: 'App lock' });

function deferredPage() {
  let resolve!: (page: RideHistoryPage) => void;
  let reject!: (reason: unknown) => void;
  let settled = false;
  const promise = new Promise<RideHistoryPage>((done, fail) => {
    resolve = page => {
      settled = true;
      done(page);
    };
    reject = reason => {
      settled = true;
      fail(reason);
    };
  });
  return { promise, resolve, reject, settled: () => settled };
}
function deferredReceipt() {
  let resolve!: (receipt: Receipt) => void;
  let reject!: (reason: unknown) => void;
  let settled = false;
  const promise = new Promise<Receipt>((done, fail) => {
    resolve = receipt => {
      settled = true;
      done(receipt);
    };
    reject = reason => {
      settled = true;
      fail(reason);
    };
  });
  return { promise, resolve, reject, settled: () => settled };
}
function LanguageScope({
  language,
  children,
}: {
  language: ReturnType<typeof createLanguageStore>;
  children: ReactNode;
}) {
  const current = useStore(language, state => state.language);
  return (
    <LanguageContext.Provider value={current}>
      {children}
    </LanguageContext.Provider>
  );
}
const noStorage = { get: () => undefined, set: () => {}, remove: () => {} };

async function setupNative({
  roles = ['rider'] as Me['roles'],
  lockEnabled = false,
  rideHistory = jest.fn(async (): Promise<RideHistoryPage> => ({
    items: [],
    nextCursor: null,
  })),
  earnings = jest.fn(async () => ({ buckets: [] })),
  receipt = jest.fn<Promise<Receipt>, [string]>(),
  rate = jest.fn(),
  debug = null,
}: {
  roles?: Me['roles'];
  lockEnabled?: boolean;
  rideHistory?: jest.Mock;
  earnings?: jest.Mock;
  receipt?: jest.Mock;
  rate?: jest.Mock;
  debug?: ReactNode;
} = {}) {
  const session = createSessionStore();
  const appConfig = createAppConfigStore();
  const notification = createStore<NotificationTarget | null>()(() => null);
  const security = createSecurityStore();
  if (lockEnabled) security.getState().update({ enabled: true });
  const driverMode = createDriverModeStore();
  driverMode.setState({ verification: 'pending' });
  const activeRide = createActiveRideStore();
  const connection = createConnectionStore();
  const language = createLanguageStore(noStorage, () => 'en-US');
  session.getState().signedIn({ id: 'u-1', phone: '+85512345678', roles });
  appConfig.getState().setGate({ status: 'ok' });
  const core = {
    stores: {
      session,
      appConfig,
      notification,
      driverMode,
      connection,
      activeRide,
      security,
      language,
    },
    api: {
      requestOtp: jest.fn(),
      quote: jest.fn(),
      rideHistory,
      earnings,
      receipt,
      rate,
    },
    book: jest.fn(),
    signIn: jest.fn(),
    setOnline: jest.fn(),
    refreshAvailability: jest.fn(),
    accept: jest.fn(),
    decline: jest.fn(),
    step: jest.fn(),
    cancel: jest.fn(),
    queue: {
      pending: () => ({ steps: [], points: 0 }),
      subscribeSteps: () => () => {},
    },
    becomeDriver: jest.fn(),
    enableLock: jest.fn(async () => {
      security.getState().update({ enabled: true });
    }),
    disableLock: jest.fn<Promise<PinCheck>, [string]>(async () => {
      security.getState().update({ enabled: false, locked: false, waitMs: 0 });
      return { ok: true as const };
    }),
    unlock: jest.fn<Promise<PinCheck>, [string]>(async () => {
      security.getState().update({ locked: false });
      return { ok: true as const };
    }),
    interruptPinCheck: jest.fn(),
    signOut: jest.fn(),
    pinWaitMs: () => 0,
  };
  const view = await render(
    <LanguageScope language={language}>
      <RootNavigator
        core={core}
        requestLocationPermission={jest.fn()}
        getCurrentLocation={jest.fn()}
        refreshLocationPermission={jest.fn()}
        debug={debug}
      />
    </LanguageScope>,
  );
  return { core, session, security, appConfig, activeRide, view };
}

test('translates native tab titles and pushed headers in Khmer and back to English', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const rideId = '00000000-0000-4000-8000-000000000001';
  const rideHistory = jest.fn(async () => ({
    items: [historyItem(rideId)],
    nextCursor: null,
  }));
  const receipt = jest.fn(async () => receiptFor(rideId));
  const { core, session } = await setupNative({ rideHistory, receipt });
  await act(() =>
    core.stores.activeRide.getState().applyRide(riderTrip, 'rider'),
  );

  await selectNativeTab('Account');
  await fireEvent.press(screen.getByRole('radio', { name: 'ខ្មែរ' }));
  expect(nativeTabs().map(tab => tab.props.title)).toEqual([
    'ទំព័រដើម',
    'សកម្មភាព',
    'គណនី',
  ]);

  await selectNativeTab('ទំព័រដើម');
  await fireEvent.press(
    screen.getByRole('button', { name: 'បើកផែនទីបង្ហាញការធ្វើដំណើរផ្ទាល់' }),
  );
  expect(headerConfigs()).toContainEqual(
    expect.objectContaining({
      title: 'ផែនទីបង្ហាញការធ្វើដំណើរផ្ទាល់',
      backTitle: 'ត្រឡប់ក្រោយ',
    }),
  );
  await fireEvent(lastHeaderBack(), 'headerBackButtonClicked');

  await selectNativeTab('សកម្មភាព');
  await fireEvent.press(
    await screen.findByRole('button', { name: /5,000 ៛/ }),
  );
  expect(headerConfigs()).toContainEqual(
    expect.objectContaining({ title: 'បង្កាន់ដៃ', backTitle: 'ត្រឡប់ក្រោយ' }),
  );
  await fireEvent(lastHeaderBack(), 'headerBackButtonClicked');

  await selectNativeTab('គណនី');
  await fireEvent.press(screen.getByRole('radio', { name: 'English' }));
  expect(nativeTabs().map(tab => tab.props.title)).toEqual([
    'Home',
    'Activity',
    'Account',
  ]);

  await act(() =>
    session
      .getState()
      .signedIn({ id: 'u-1', phone: '+85512345678', roles: ['driver'] }),
  );
  await selectNativeTab('Account');
  await fireEvent.press(screen.getByRole('radio', { name: 'ខ្មែរ' }));
  expect(nativeTabs().map(tab => tab.props.title)).toEqual([
    'ទំព័រដើម',
    'ចំណូល',
    'គណនី',
  ]);
  await fireEvent.press(screen.getByRole('radio', { name: 'English' }));
  expect(nativeTabs().map(tab => tab.props.title)).toEqual([
    'Home',
    'Earnings',
    'Account',
  ]);
});

test('keeps the native live ride map across a same-role refresh and returns with Back to ride', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const { core, session } = await setupNative();
  await act(() =>
    core.stores.activeRide.getState().applyRide(riderTrip, 'rider'),
  );
  await fireEvent.press(
    screen.getByRole('button', { name: 'Open live ride map' }),
  );
  expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();

  await act(() =>
    session
      .getState()
      .signedIn({ id: 'u-1', phone: '+85512345678', roles: ['rider'] }),
  );
  expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();

  await act(() =>
    core.stores.activeRide
      .getState()
      .applyRide({ ...riderTrip, status: 'completed', version: 2 }, 'rider'),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Back to ride' }));
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByLabelText('Live ride map')).toBeNull();
});

test('drops the native map on a role refresh to dual roles and updates native tabs', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const { core, session } = await setupNative();
  await act(() =>
    core.stores.activeRide.getState().applyRide(riderTrip, 'rider'),
  );
  await fireEvent.press(
    screen.getByRole('button', { name: 'Open live ride map' }),
  );
  expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();

  await act(() =>
    session
      .getState()
      .signedIn({
        id: 'u-1',
        phone: '+85512345678',
        roles: ['rider', 'driver'],
      }),
  );
  expect(screen.queryByLabelText('Live ride map')).toBeNull();
  expect(nativeTabs().map(tab => tab.props.title)).toEqual([
    'Home',
    'Earnings',
    'Account',
  ]);
  expect(
    screen.getByRole('header', { name: 'Application under review' }),
  ).toBeOnTheScreen();
});

test('keeps native DisablePin busy, ignores Cancel and rejects a wrong PIN before turning the lock off', async () => {
  const { core, security } = await setupNative({ lockEnabled: true });
  let finish:
    | ((check: { ok: false; waitMs: number }) => void)
    | undefined;
  let settled = false;
  core.disableLock.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = check => {
          settled = true;
          resolve(check);
        };
      }),
  );
  await selectNativeTab('Account');
  expect(appLockSwitch()).toBeChecked();
  await fireEvent.press(appLockSwitch());
  expect(
    screen.getByRole('header', { name: 'Turn off app lock' }),
  ).toBeOnTheScreen();
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '000000');
  const turnOff = () => screen.getByRole('button', { name: 'Turn off' });
  await act(async () => {
    await fireEvent.press(turnOff());
    await fireEvent.press(turnOff());
  });
  expect(core.disableLock).toHaveBeenCalledTimes(1);
  expect(core.disableLock).toHaveBeenCalledWith('000000');
  expect(turnOff()).toBeDisabled();
  expect(turnOff()).toBeBusy();
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
  expect(
    screen.getByRole('header', { name: 'Turn off app lock' }),
  ).toBeOnTheScreen();
  try {
    await act(async () => {
      finish?.({ ok: false, waitMs: 0 });
    });
  } finally {
    if (!settled) finish?.({ ok: false, waitMs: 0 });
  }
  expect(
    screen.getByText(
      'Could not turn off app lock. Check your PIN and try again.',
    ),
  ).toBeOnTheScreen();
  expect(security.getState().enabled).toBe(true);
  expect(screen.getByLabelText('6-digit PIN')).toHaveProp('value', '');

  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('header', { name: 'Account' })).toBeOnTheScreen();
  expect(appLockSwitch()).toBeChecked();

  core.disableLock.mockImplementationOnce(async () => {
    security.getState().update({ enabled: false, locked: false, waitMs: 0 });
    return { ok: true };
  });
  await fireEvent.press(appLockSwitch());
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.press(turnOff());
  expect(core.disableLock).toHaveBeenLastCalledWith('123456');
  expect(screen.getByRole('header', { name: 'Account' })).toBeOnTheScreen();
  expect(appLockSwitch()).not.toBeChecked();
});

test('opens native driver and rider receipts from dual-role Earnings and recovers from a rejected rating', async () => {
  jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse('2026-11-21T12:00:00.000Z'));
  const driverRideId = '00000000-0000-4000-8000-000000000011';
  const riderRideId = '00000000-0000-4000-8000-000000000012';
  const rideHistory = jest.fn(async (as: string) => ({
    items: [historyItem(as === 'driver' ? driverRideId : riderRideId)],
    nextCursor: null,
  }));
  const receipt = jest.fn(async (rideId: string) =>
    receiptFor(
      rideId,
      rideId === driverRideId
        ? { commission: khr(850), earnings: khr(4150) }
        : null,
    ),
  );
  const rate = jest.fn();
  await setupNative({
    roles: ['rider', 'driver'],
    rideHistory,
    receipt,
    rate,
  });

  await selectNativeTab('Earnings');
  await fireEvent.press(screen.getByRole('button', { name: 'Your trips' }));
  expect(rideHistory).toHaveBeenLastCalledWith('driver');
  await fireEvent.press(
    await screen.findByRole('button', { name: /Completed, Remork/ }),
  );
  expect(receipt).toHaveBeenLastCalledWith(driverRideId);
  expect(screen.getByText('4,150 ៛')).toBeOnTheScreen();
  await fireEvent(lastHeaderBack(), 'headerBackButtonClicked');
  await fireEvent(lastHeaderBack(), 'headerBackButtonClicked');

  await fireEvent.press(screen.getByRole('button', { name: 'Your rides' }));
  expect(rideHistory).toHaveBeenLastCalledWith('rider');
  await fireEvent.press(
    await screen.findByRole('button', { name: /Completed, Remork/ }),
  );
  expect(receipt).toHaveBeenLastCalledWith(riderRideId);
  let fail: ((reason: unknown) => void) | undefined;
  let settled = false;
  rate.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reason => {
          settled = true;
          reject(reason);
        };
      }),
  );
  await fireEvent(
    screen.getByRole('adjustable', { name: 'Rating' }),
    'accessibilityAction',
    { nativeEvent: { actionName: 'increment' } },
  );
  const sendRating = () => screen.getByRole('button', { name: 'Send rating' });
  await act(async () => {
    await fireEvent.press(sendRating());
    await fireEvent.press(sendRating());
  });
  expect(rate).toHaveBeenCalledTimes(1);
  expect(rate).toHaveBeenCalledWith(riderRideId, { stars: 1 });
  expect(sendRating()).toBeBusy();
  expect(sendRating()).toBeDisabled();
  try {
    await act(async () => {
      fail?.(new ApiError(500, null));
    });
  } finally {
    if (!settled) fail?.(new ApiError(500, null));
  }
  expect(
    screen.getByText("Couldn't send your rating. Try again."),
  ).toBeOnTheScreen();
  expect(screen.getByRole('adjustable', { name: 'Rating' })).toBeOnTheScreen();
  expect(sendRating()).toBeEnabled();

  rate.mockResolvedValueOnce({
    rideId: riderRideId,
    stars: 1,
    comment: null,
  });
  await fireEvent.press(sendRating());
  expect(rate).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Thanks for rating')).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Send rating' })).toBeNull();
});

test('a native tab refocus refresh wins over a rejecting page-two fetch', async () => {
  const pageTwo = deferredPage();
  const refreshed = deferredPage();
  let firstMode: 'page1' | 'refreshing' = 'page1';
  const rideHistory = jest.fn((_as: string, cursor?: string) => {
    if (cursor === 'page-2') return pageTwo.promise;
    return firstMode === 'page1'
      ? Promise.resolve({
          items: [historyItem('00000000-0000-4000-8000-000000000001')],
          nextCursor: 'page-2',
        } satisfies RideHistoryPage)
      : refreshed.promise;
  });
  await setupNative({ rideHistory });

  await selectNativeTab('Activity');
  await screen.findByRole('button', { name: /Completed, Remork/ });
  const firstPageLoads = () =>
    rideHistory.mock.calls.filter(([, cursor]) => cursor === undefined).length;
  await waitFor(() => {
    expect(firstPageLoads()).toBe(2);
    expect(
      screen.getByTestId('ride-history-list').props.refreshControl.props
        .refreshing,
    ).toBe(false);
  });
  await act(() => {
    screen
      .getByTestId('ride-history-list')
      .props.onEndReached?.({ distanceFromEnd: 0 });
  });
  expect(rideHistory).toHaveBeenLastCalledWith('rider', 'page-2');
  firstMode = 'refreshing';
  await selectNativeTab('Home');
  await selectNativeTab('Activity');
  expect(firstPageLoads()).toBe(3);
  expect(
    screen.getByTestId('ride-history-list').props.refreshControl.props
      .refreshing,
  ).toBe(true);
  try {
    await act(async () => {
      pageTwo.reject(new ApiError(500, null));
    });
    expect(screen.queryByText('Could not load more rides.')).toBeNull();
    await act(async () => {
      refreshed.resolve({
        items: [
          historyItem('00000000-0000-4000-8000-000000000002', {
            vehicleType: 'moto',
            createdAt: '2026-11-20T16:59:00.000Z',
          }),
        ],
        nextCursor: null,
      });
    });
    expect(
      screen.getByRole('button', { name: /Completed, Motorbike/ }),
    ).toBeOnTheScreen();
    expect(
      screen.queryByRole('button', { name: /Completed, Remork/ }),
    ).toBeNull();
    expect(screen.queryByText('Could not load more rides.')).toBeNull();
  } finally {
    if (!pageTwo.settled()) pageTwo.resolve({ items: [], nextCursor: null });
    if (!refreshed.settled()) refreshed.resolve({ items: [], nextCursor: null });
  }
});

test('asks before native Account sign-out and retries after a rejected sign-out', async () => {
  const alert = jest.spyOn(Alert, 'alert');
  const { core, session, security } = await setupNative();
  await selectNativeTab('Account');
  const alertButtons = () => {
    const [, , buttons] = alert.mock.lastCall ?? [];
    return buttons ?? [];
  };
  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  expect(alert).toHaveBeenCalledWith('Sign out?', undefined, expect.any(Array));
  const [cancel] = alertButtons();
  await act(async () => cancel.onPress?.());
  expect(core.signOut).not.toHaveBeenCalled();
  expect(session.getState().status).toBe('signed_in');
  expect(screen.getByRole('header', { name: 'Account' })).toBeOnTheScreen();

  let fail: ((reason: Error) => void) | undefined;
  let settled = false;
  core.signOut.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reason => {
          settled = true;
          reject(reason);
        };
      }),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  const [, confirm] = alertButtons();
  await act(async () => {
    confirm.onPress?.();
    confirm.onPress?.();
  });
  expect(core.signOut).toHaveBeenCalledTimes(1);
  const signOutButton = () => screen.getByRole('button', { name: 'Sign out' });
  expect(signOutButton()).toBeBusy();
  expect(signOutButton()).toBeDisabled();
  try {
    await act(async () => {
      fail?.(new Error('offline'));
    });
  } finally {
    if (!settled) fail?.(new Error('offline'));
  }
  expect(screen.getByText('Something went wrong. Try again.')).toBeOnTheScreen();
  expect(signOutButton()).toBeEnabled();

  core.signOut.mockImplementationOnce(async () => {
    security.getState().update({ enabled: false, locked: false, waitMs: 0 });
    session.getState().signedOut();
  });
  await fireEvent.press(signOutButton());
  const [, retry] = alertButtons();
  await act(async () => retry.onPress?.());
  expect(core.signOut).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
  expect(nativeTabs()).toHaveLength(0);
});

test.each(['loaded', 'resolves late', 'rejects late'] as const)(
  'clears the native receipt (%s) on sign-out and starts the next account fresh', async mode => {
    const rideId = '00000000-0000-4000-8000-000000000001';
    const receiptDeferred = deferredReceipt();
    const rideHistory = jest.fn(async () => ({
      items: [historyItem(rideId)],
      nextCursor: null,
    }));
    const receipt =
      mode === 'loaded'
        ? jest.fn(async () => receiptFor(rideId))
        : jest.fn(() => receiptDeferred.promise);
    const { session } = await setupNative({ rideHistory, receipt });
    await selectNativeTab('Activity');
    await fireEvent.press(
      await screen.findByRole('button', { name: /Completed, Remork/ }),
    );
    if (mode === 'loaded') {
      expect(screen.getByText('21 November 2026, 00:00')).toBeOnTheScreen();
    } else {
      expect(screen.getByText('Loading receipt…')).toBeOnTheScreen();
    }
    try {
      await act(() => session.getState().signedOut());
      expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
      expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(
        false,
      );
      if (mode !== 'loaded') {
        await act(async () => {
          if (mode === 'resolves late')
            receiptDeferred.resolve(receiptFor(rideId));
          else receiptDeferred.reject(new ApiError(500, null));
        });
        expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
        expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
        expect(screen.queryByText('Could not load the receipt.')).toBeNull();
        expect(screen.queryByText('Offline')).toBeNull();
      }
    } finally {
      if (!receiptDeferred.settled())
        receiptDeferred.resolve(receiptFor(rideId));
    }

    await act(() =>
      session
        .getState()
        .signedIn({ id: 'u-2', phone: '+85512345679', roles: ['rider'] }),
    );
    expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
    expect(nativeTabs().map(tab => tab.props.title)).toEqual([
      'Home',
      'Activity',
      'Account',
    ]);
    expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(
      false,
    );
    expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
  },
);

test('a direct account switch on the same role drops the native Receipt and resets to Home', async () => {
  const rideId = '00000000-0000-4000-8000-000000000001';
  const rideHistory = jest.fn(async () => ({
    items: [historyItem(rideId)],
    nextCursor: null,
  }));
  const receipt = jest.fn(async () => receiptFor(rideId));
  const { session } = await setupNative({ rideHistory, receipt });
  await selectNativeTab('Activity');
  await fireEvent.press(
    await screen.findByRole('button', { name: /Completed, Remork/ }),
  );
  expect(screen.getByText('21 November 2026, 00:00')).toBeOnTheScreen();

  await act(() =>
    session
      .getState()
      .signedIn({ id: 'u-2', phone: '+85512345679', roles: ['rider'] }),
  );
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
  expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(false);
  expect(nativeTabs().map(tab => tab.props.title)).toEqual([
    'Home',
    'Activity',
    'Account',
  ]);
});
