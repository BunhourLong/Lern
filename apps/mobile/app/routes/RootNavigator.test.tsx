import type {
  Me,
  Receipt,
  RideHistoryItem,
  RideHistoryPage,
  RideHistoryQuery,
} from '@lern/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { createContext, useContext, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  Alert,
  Linking,
  Modal,
  Platform,
  StyleSheet,
  Text,
  useColorScheme,
} from 'react-native';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { themes } from '@theme';
import { InteractionContext } from '../hooks/use-interaction';
import type { NotificationTarget } from '../boot/core';
import { ApiError } from '../services/api.service';
import { LanguageContext } from '../i18n';
import type { PinCheck } from '../services/pin-lock.service';
import { createActiveRideStore } from '../stores/active-ride.store';
import { createAppConfigStore } from '../stores/app-config.store';
import { createConnectionStore } from '../stores/connection.store';
import { createLanguageStore } from '../stores/language.store';
import { createDriverModeStore } from '../stores/driver-mode.store';
import { createSecurityStore } from '../stores/security.store';
import { createSessionStore } from '../stores/session.store';
import { RootNavigator } from './RootNavigator';

jest.mock('react-native/Libraries/Utilities/useColorScheme', () => ({
  default: jest.fn(),
}));

jest.mock('expo-glass-effect', () => ({
  isLiquidGlassAvailable: () => false,
}));

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

const runtime = globalThis as typeof globalThis & { __DEV__: boolean };
const storeUrl = 'https://example.com/lern';
const me = (...roles: Me['roles']): Me => ({
  id: 'u-1',
  phone: '+85512345678',
  roles,
});
const mockColorScheme = jest.mocked(useColorScheme);
const appLockSwitch = () => screen.getByRole('switch', { name: 'App lock' });

beforeEach(() => {
  mockColorScheme.mockReturnValue('light');
});

afterEach(() => jest.restoreAllMocks());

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
const headerConfigs = () =>
  screen.container
    .queryAll(node => node.type === 'RNSScreenStackHeaderConfig')
    .map(header => header.props);
const lastBackButton = () =>
  screen.container
    .queryAll(
      node =>
        node.type === 'RNSScreen' &&
        typeof node.props.onHeaderBackButtonClicked === 'function',
    )
    .at(-1)!;
const historyList = () => screen.getByTestId('ride-history-list');
const reachListEnd = () =>
  act(() => {
    historyList().props.onEndReached?.({ distanceFromEnd: 0 });
  });
const pullHistoryRefresh = () => {
  const control = historyList().props.refreshControl;
  return act(() => {
    control.props.onRefresh();
  });
};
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
    <LanguageContext.Provider value={current}>{children}</LanguageContext.Provider>
  );
}

function setup(
  foreground = true,
  debug = <Text accessibilityRole="header">Debug tools</Text>,
) {
  const session = createSessionStore();
  const security = createSecurityStore();
  const appConfig = createAppConfigStore();
  const driverMode = createDriverModeStore();
  driverMode.setState({ verification: 'pending' });
  const connection = createConnectionStore();
  const getCurrentLocation = jest.fn(async () => ({
    status: 'ok' as const,
    point: { lat: 11.57, lng: 104.93 },
  }));
  const requestLocationPermission = jest.fn(async () => 'always' as const);
  const notification = createStore<NotificationTarget | null>()(() => null);
  const requestOtp = jest
    .fn<Promise<undefined>, [string]>()
    .mockResolvedValue(undefined);
  const rideHistory = jest.fn<
    Promise<RideHistoryPage>,
    [RideHistoryQuery['as'], string?]
  >(async () => ({ items: [], nextCursor: null }));
  const receipt = jest.fn<Promise<Receipt>, [string]>();
  const rate = jest.fn();
  const signIn = jest
    .fn<Promise<void>, [string, string]>()
    .mockResolvedValue(undefined);
  const enableLock = jest.fn(async () =>
    security.getState().update({ enabled: true }),
  );
  const disableLock = jest.fn<Promise<PinCheck>, [string]>(async () => {
    security.getState().update({ enabled: false, locked: false, waitMs: 0 });
    return { ok: true as const };
  });
  const core = {
    stores: {
      session,
      security,
      appConfig,
      notification,
      driverMode,
      connection,
      activeRide: createActiveRideStore(),
      language: createLanguageStore(
        { get: () => undefined, set: () => {}, remove: () => {} },
        () => 'en-US',
      ),
    },
    api: {
      requestOtp,
      quote: jest.fn(),
      rideHistory,
      receipt,
      rate,
      earnings: jest.fn(async () => ({ buckets: [] })),
    },
    book: jest.fn(),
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
    signIn,
    becomeDriver: jest.fn(async () => {
      session.getState().signedIn(me('rider', 'driver'));
    }),
    unlock: jest.fn(async () => {
      security.getState().update({ locked: false });
      return { ok: true as const };
    }),
    signOut: jest.fn(),
    enableLock,
    disableLock,
    interruptPinCheck: jest.fn(),
    pinWaitMs: () => 0,
  };
  const navigator = (
    <RootNavigator
      core={core}
      foreground={foreground}
      debug={debug}
      getCurrentLocation={getCurrentLocation}
      requestLocationPermission={requestLocationPermission}
      refreshLocationPermission={jest.fn()}
    />
  );
  return {
    core,
    enableLock,
    session,
    security,
    appConfig,
    notification,
    navigator,
    getCurrentLocation,
    requestOtp,
    requestLocationPermission,
    signIn,
  };
}

test('opens rider history from Activity through the injected API', async () => {
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  expect(core.api.rideHistory).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));

  expect(core.api.rideHistory).toHaveBeenCalledWith('rider');
  expect(screen.getByRole('header', { name: 'Activity' })).toBeOnTheScreen();
  expect(screen.getByText('No rides yet')).toBeOnTheScreen();
});

test.each([
  { role: 'rider' as const, middle: 'Activity', api: 'rideHistory' as const },
  { role: 'driver' as const, middle: 'Earnings', api: 'earnings' as const },
])(
  'reloads $middle each time the $role returns to its tab',
  async ({ role, middle, api }) => {
    const { core, session, appConfig, navigator } = setup();
    session.getState().signedIn(me(role));
    appConfig.getState().setGate({ status: 'ok' });
    await render(navigator);
    const open = (name: string) =>
      fireEvent.press(screen.getByRole('tab', { name }));

    await open(middle);
    expect(core.api[api]).toHaveBeenCalledTimes(1);
    await open('Home');
    await open(middle);
    expect(core.api[api]).toHaveBeenCalledTimes(2);
    await open('Account');
    await open(middle);
    expect(core.api[api]).toHaveBeenCalledTimes(3);
  },
);

test('opens Your rides and Your trips from Earnings and a completed driver receipt', async () => {
  const { core, session, appConfig, navigator } = setup();
  const rideId = '00000000-0000-4000-8000-000000000001';
  const pickup = { lat: 11.55, lng: 104.92 };
  const dropoff = { lat: 11.54, lng: 104.92 };
  const fare = { amountMinor: 5000, currency: 'KHR' } as const;
  const zero = { ...fare, amountMinor: 0 };
  const createdAt = '2026-11-20T16:45:00.000Z';
  core.api.rideHistory.mockResolvedValue({
    items: [
      {
        id: rideId,
        status: 'completed',
        version: 3,
        vehicleType: 'remork',
        pickup,
        dropoff,
        fare,
        createdAt,
      },
    ],
    nextCursor: null,
  });
  core.api.receipt.mockResolvedValue({
    rideId,
    vehicleType: 'remork',
    pickup,
    dropoff,
    completedAt: createdAt,
    distanceM: 3449,
    durationS: 900,
    surgeBp: 10_000,
    lines: { trip: fare, bookingFee: zero, surge: zero },
    total: fare,
    driver: {
      commission: { ...fare, amountMinor: 850 },
      earnings: { ...fare, amountMinor: 4150 },
    },
  });
  session.getState().signedIn(me('rider', 'driver'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  expect(screen.queryByRole('tab', { name: 'Activity' })).toBeNull();
  await fireEvent.press(screen.getByRole('tab', { name: 'Earnings' }));
  expect(core.api.earnings).toHaveBeenCalledWith(
    expect.objectContaining({ by: 'day' }),
  );

  async function openHistory(title: string, as: 'driver' | 'rider') {
    await fireEvent.press(screen.getByRole('button', { name: title }));
    expect(core.api.rideHistory).toHaveBeenLastCalledWith(as);
    expect(
      screen.container
        .queryAll(node => node.type === 'RNSScreenStackHeaderConfig')
        .map(header => header.props),
    ).toContainEqual(expect.objectContaining({ title, backTitle: 'Back' }));
  }

  await openHistory('Your rides', 'rider');
  const ridesScreen = screen.container
    .queryAll(
      node =>
        node.type === 'RNSScreen' &&
        typeof node.props.onHeaderBackButtonClicked === 'function',
    )
    .at(-1)!;
  await fireEvent(ridesScreen, 'headerBackButtonClicked');
  await openHistory('Your trips', 'driver');
  expect(screen.queryByText('Activity')).toBeNull();
  await fireEvent.press(
    screen.getByRole('button', { name: /Completed, Remork/ }),
  );

  expect(core.api.receipt).toHaveBeenCalledWith(rideId);
  expect(screen.getByText('4,150 ៛')).toBeOnTheScreen();
});

test('opens the native-header receipt from Activity and submits its rating through the API', async () => {
  const { core, session, appConfig, navigator } = setup();
  const rideId = '00000000-0000-4000-8000-000000000001';
  const pickup = { lat: 11.55, lng: 104.92 };
  const dropoff = { lat: 11.54, lng: 104.92 };
  const fare = { amountMinor: 5000, currency: 'KHR' } as const;
  const zero = { ...fare, amountMinor: 0 };
  jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse('2026-11-21T12:00:00.000Z'));
  core.api.rate.mockResolvedValue({ rideId, stars: 1, comment: null });
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  core.api.rideHistory.mockResolvedValue({
    items: [
      {
        id: rideId,
        status: 'completed',
        version: 3,
        vehicleType: 'remork',
        pickup,
        dropoff,
        fare,
        createdAt: '2026-11-20T16:45:00.000Z',
      },
    ],
    nextCursor: null,
  });
  core.api.receipt.mockResolvedValue({
    rideId,
    vehicleType: 'remork',
    pickup,
    dropoff,
    completedAt: '2026-11-20T17:00:00.000Z',
    distanceM: 3449,
    durationS: 900,
    surgeBp: 10_000,
    lines: { trip: fare, bookingFee: zero, surge: zero },
    total: fare,
    driver: null,
  });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  await fireEvent.press(
    screen.getByRole('button', { name: /Completed, Remork/ }),
  );

  expect(core.api.receipt).toHaveBeenCalledTimes(1);
  expect(core.api.receipt).toHaveBeenCalledWith(rideId);
  expect(screen.getByText('21 November 2026, 00:00')).toBeOnTheScreen();
  expect(
    screen.container
      .queryAll(node => node.type === 'RNSScreenStackHeaderConfig')
      .map(header => header.props),
  ).toContainEqual(
    expect.objectContaining({ title: 'Receipt', backTitle: 'Back' }),
  );

  await fireEvent(
    screen.getByRole('adjustable', { name: 'Rating' }),
    'accessibilityAction',
    {
      nativeEvent: { actionName: 'increment' },
    },
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Send rating' }));
  expect(core.api.rate).toHaveBeenCalledWith(rideId, { stars: 1 });
});

test('wires the driver Home toggle to the injected permission and core action', async () => {
  const { core, session, appConfig, navigator, requestLocationPermission } =
    setup();
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  core.stores.driverMode.setState({
    availability: 'offline',
    verification: 'verified',
  });
  core.stores.connection.getState().setConnected(true);
  await render(navigator);
  await fireEvent.press(screen.getByRole('button', { name: 'Go online' }));

  expect(requestLocationPermission).toHaveBeenCalledTimes(1);
  expect(core.setOnline).toHaveBeenCalledWith(true);
});

test('wires rider Home GPS, quote and booking to their injected actions', async () => {
  const { core, session, appConfig, navigator, getCurrentLocation } = setup();
  const pickup = { lat: 11.57, lng: 104.93 };
  const dropoff = { lat: 11.5696, lng: 104.9211 };
  const fare = { amountMinor: 5000, currency: 'KHR' } as const;
  core.api.quote.mockResolvedValue({
    id: 'quote-1',
    vehicleType: 'moto',
    distanceM: 1850,
    fare,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  core.book.mockImplementation(async () => {
    core.stores.activeRide.getState().applyRide(
      {
        id: 'ride-1',
        status: 'searching',
        version: 1,
        vehicleType: 'moto',
        pickup,
        dropoff,
        fare,
      },
      'rider',
    );
  });
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  core.stores.connection.getState().setConnected(true);
  await render(navigator);

  await fireEvent.press(
    screen.getByRole('button', { name: 'Use current location' }),
  );
  expect(getCurrentLocation).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Central Market' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Get fare quote' }));
  expect(core.api.quote).toHaveBeenCalledWith({
    pickup,
    dropoff,
    vehicleType: 'moto',
  });
  await fireEvent.press(screen.getByRole('button', { name: 'Book ride' }));
  expect(core.book).toHaveBeenCalledWith('quote-1', expect.any(String));
  expect(screen.getByText('Looking for a driver')).toBeOnTheScreen();
});

test('wires the driver Home offer and its actions to core', async () => {
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  core.stores.driverMode.setState({
    availability: 'reserved',
    verification: 'verified',
  });
  core.stores.connection.getState().setConnected(true);
  core.stores.activeRide.getState().applyOffer({
    id: 'offer-1',
    rideId: 'ride-1',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    distanceM: 850,
    vehicleType: 'remork',
    pickup: { lat: 11.55, lng: 104.92 },
    dropoff: { lat: 11.54, lng: 104.92 },
    fare: { amountMinor: 12_000, currency: 'KHR' },
  });
  await render(navigator);
  await fireEvent.press(screen.getByRole('button', { name: 'Accept' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Decline' }));

  expect(core.accept).toHaveBeenCalledWith('offer-1');
  expect(core.decline).toHaveBeenCalledWith('offer-1');
});

test('keeps Rider Home free of inline reconnecting banners', async () => {
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  const { connection } = core.stores;

  await render(navigator);
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByText('Reconnecting…')).toBeNull();

  await act(() => connection.getState().setConnected(true));
  expect(screen.queryByRole('alert')).toBeNull();

  await act(() => connection.getState().setConnected(false));
  expect(screen.queryByText('Reconnecting…')).toBeNull();
});

test('keeps a locked rider’s notification queued after navigation is ready', async () => {
  const { session, security, appConfig, notification, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  security.getState().update({ enabled: true, locked: true });
  const target = {
    type: 'ride',
    id: 'ride-1',
    status: 'driver_arrived',
  } as const;
  notification.setState(target, true);
  await render(navigator);
  expect(notification.getState()).toBe(target);
  expect(screen.queryAllByRole('tab')).toHaveLength(0);
  expect(screen.getByLabelText('6-digit PIN')).toBeOnTheScreen();
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Unlock' }));
  expect(
    screen.getByRole('header', { name: 'Driver arrived' }),
  ).toBeOnTheScreen();
  expect(notification.getState()).toBeNull();
});

test('enrolls from Account after both PIN entries match', async () => {
  const { enableLock, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  await fireEvent.press(appLockSwitch());
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.changeText(screen.getByLabelText('Confirm PIN'), '123457');
  await fireEvent.press(screen.getByRole('button', { name: 'Save PIN' }));
  expect(enableLock).not.toHaveBeenCalled();
  expect(screen.getByText('The PINs must match.')).toBeOnTheScreen();
  await fireEvent.changeText(screen.getByLabelText('Confirm PIN'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Save PIN' }));
  expect(enableLock).toHaveBeenCalledWith('123456');
  expect(appLockSwitch()).toBeChecked();
});

test('turns app lock off through the PIN screen and returns to Account', async () => {
  const { core, security, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  security.getState().update({ enabled: true });
  await render(navigator);

  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  expect(appLockSwitch()).toBeChecked();
  await fireEvent.press(appLockSwitch());
  expect(
    screen.getByRole('header', { name: 'Turn off app lock' }),
  ).toBeOnTheScreen();
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Turn off' }));

  expect(core.disableLock).toHaveBeenCalledWith('123456');
  expect(screen.getByRole('header', { name: 'Account' })).toBeOnTheScreen();
  expect(appLockSwitch()).not.toBeChecked();
});

test('cancelling the turn-off PIN keeps app lock on', async () => {
  const { core, security, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  security.getState().update({ enabled: true });
  await render(navigator);

  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  await fireEvent.press(appLockSwitch());
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));

  expect(core.disableLock).not.toHaveBeenCalled();
  expect(screen.getByRole('header', { name: 'Account' })).toBeOnTheScreen();
  expect(appLockSwitch()).toBeChecked();
});

test('opens the driver application from rider Account and resets to Driver Home on success', async () => {
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  expect(appLockSwitch()).not.toBeChecked();
  await fireEvent.press(
    screen.getByRole('button', { name: 'Drive with Lern' }),
  );
  expect(
    screen.container
      .queryAll(node => node.type === 'RNSScreenStackHeaderConfig')
      .map(header => header.props),
  ).toContainEqual(
    expect.objectContaining({ title: 'Drive with Lern', backTitle: 'Back' }),
  );
  await fireEvent.press(screen.getByRole('radio', { name: 'Motorbike' }));
  await fireEvent.changeText(screen.getByLabelText('License plate'), 'PP 1');
  await fireEvent.press(
    screen.getByRole('button', { name: 'Send application' }),
  );

  expect(core.becomeDriver).toHaveBeenCalledWith({
    vehicleType: 'moto',
    plate: 'PP 1',
  });
  expect(
    screen.getByRole('header', { name: 'Application under review' }),
  ).toBeOnTheScreen();
  expect(
    screen.getByRole('tab', { name: 'Home', selected: true }),
  ).toBeOnTheScreen();
  expect(
    screen.queryByLabelText('License plate', { includeHiddenElements: true }),
  ).toBeNull();
});

test('driver Account keeps the app-lock switch and hides the application action', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider', 'driver'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  expect(appLockSwitch()).not.toBeChecked();
  expect(screen.queryByRole('button', { name: 'Drive with Lern' })).toBeNull();
});

test('requires a fresh PIN for signed-in Debug and cancels without opening it', async () => {
  const { security, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  security.getState().update({ enabled: true });
  await render(navigator);
  const openDebug = () =>
    fireEvent.press(screen.getByRole('button', { name: 'Debug' }));
  await openDebug();
  expect(screen.queryByText('Debug tools')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
  await openDebug();
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Continue' }));
  expect(screen.getByText('Debug tools')).toBeOnTheScreen();
});

test('leaves the notification queued while the app is backgrounded', async () => {
  const { session, appConfig, navigator, notification } = setup(false);
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  const target = {
    type: 'ride',
    status: 'driver_arrived',
    id: 'ride-1',
  } as const;
  notification.setState(target, true);
  await render(navigator);
  expect(notification.getState()).toBe(target);
});

test('loads until both stores are ready', async () => {
  const { session, appConfig, navigator } = setup();
  await render(navigator);
  expect(
    screen.getByRole('progressbar', { name: 'Loading' }),
  ).toBeOnTheScreen();

  await act(() => appConfig.getState().setGate({ status: 'ok' }));
  expect(
    screen.getByRole('progressbar', { name: 'Loading' }),
  ).toBeOnTheScreen();

  await act(() => session.getState().signedOut());
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
  expect(screen.getByRole('button', { name: 'Send code' })).toBeEnabled();
});

test('switches between login, rider and driver as the session changes', async () => {
  const { session, appConfig, navigator } = setup();
  appConfig.getState().setGate({ status: 'ok' });
  session.getState().signedOut();
  await render(navigator);
  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();

  await act(() => session.getState().signedIn(me('rider')));
  expect(screen.queryByLabelText('Phone number')).toBeNull();
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();

  await act(() => session.getState().signedIn(me('rider', 'driver')));
  expect(screen.queryByRole('header', { name: 'Rider home' })).toBeNull();
  expect(
    screen.getByRole('header', { name: 'Application under review' }),
  ).toBeOnTheScreen();

  await act(() => session.getState().signedOut());
  expect(
    screen.queryByRole('header', { name: 'Application under review' }),
  ).toBeNull();
  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
});

test.each([
  ['rider', 'Rider home'],
  ['driver', 'Application under review'],
] as const)(
  'replaces both sign-in screens with %s home after verification',
  async (role, title) => {
    const { session, appConfig, navigator, requestOtp, signIn } = setup();
    appConfig.getState().setGate({ status: 'ok' });
    session.getState().signedOut();
    signIn.mockImplementationOnce(async () => {
      session.getState().signedIn(me(role));
    });
    await render(navigator);

    await fireEvent.changeText(
      screen.getByLabelText('Phone number'),
      '012 345 678',
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Send code' }));
    expect(requestOtp).toHaveBeenCalledWith('+85512345678');
    expect(
      screen.getByText('Enter the code sent to +85512345678.'),
    ).toBeOnTheScreen();
    expect(
      screen.container
        .queryAll(node => node.type === 'RNSScreenStackHeaderConfig')
        .map(header => header.props),
    ).toContainEqual(
      expect.objectContaining({
        title: 'Verification code',
        backTitle: 'Back',
      }),
    );
    expect(
      screen.getByRole('button', { name: /^Resend in \d+s$/ }),
    ).toBeDisabled();

    await fireEvent.changeText(screen.getByLabelText('Code'), '123456');
    expect(signIn).toHaveBeenCalledWith('+85512345678', '123456');
    expect(screen.getByRole('header', { name: title })).toBeOnTheScreen();
    expect(
      screen.queryByLabelText('Phone number', { includeHiddenElements: true }),
    ).toBeNull();
    expect(
      screen.queryByLabelText('Code', { includeHiddenElements: true }),
    ).toBeNull();
  },
);

test('selects Driver Home when a rider on Activity becomes a driver', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  expect(screen.getByRole('header', { name: 'Activity' })).toBeOnTheScreen();

  await act(() => session.getState().signedIn(me('driver')));

  expect(
    screen.getByRole('header', { name: 'Application under review' }),
  ).toBeOnTheScreen();
  expect(
    screen.getByRole('tab', { name: 'Home', selected: true }),
  ).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Earnings' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Account' })).toBeOnTheScreen();
  expect(
    screen.queryByRole('tab', {
      name: 'Activity',
      includeHiddenElements: true,
    }),
  ).toBeNull();
  expect(
    screen.queryByRole('header', {
      name: 'Activity',
      includeHiddenElements: true,
    }),
  ).toBeNull();
});

test('removes the tabs when a user signs out from Account', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  expect(screen.getByRole('header', { name: 'Account' })).toBeOnTheScreen();

  await act(() => session.getState().signedOut());

  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
  expect(
    screen.queryByRole('tablist', { includeHiddenElements: true }),
  ).toBeNull();
});

test.each([
  { roles: ['rider'], middle: 'Activity' },
  { roles: ['driver'], middle: 'Earnings' },
  { roles: ['rider', 'driver'], middle: 'Earnings' },
] satisfies { roles: Me['roles']; middle: string }[])(
  'shows Home, $middle and Account tabs for $roles',
  async ({ roles, middle }) => {
    const { session, appConfig, navigator } = setup();
    session.getState().signedIn(me(...roles));
    appConfig.getState().setGate({ status: 'ok' });
    await render(navigator);

    expect(screen.getAllByRole('tab')).toHaveLength(3);
    for (const name of ['Home', middle, 'Account']) {
      expect(screen.getByRole('tab', { name })).toBeOnTheScreen();
    }
  },
);

test.each([
  { role: 'rider', middle: 'Activity' },
  { role: 'driver', middle: 'Earnings' },
] as const)('opens each $role tab', async ({ role, middle }) => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me(role));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  for (const name of [middle, 'Account']) {
    await fireEvent.press(screen.getByRole('tab', { name }));
    expect(screen.getByRole('header', { name })).toBeOnTheScreen();
    if (name === 'Account') expect(appLockSwitch()).not.toBeChecked();
    else if (name === 'Activity')
      expect(screen.getByText('No rides yet')).toBeOnTheScreen();
    else {
      expect(screen.getByRole('tab', { name: 'Day' })).toBeSelected();
      expect(
        screen.getByRole('button', { name: 'Your trips' }),
      ).toBeOnTheScreen();
      expect(screen.queryByRole('button', { name: 'Your rides' })).toBeNull();
    }
  }
});

test('opens the root Debug screen from the Home tab', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  expect(
    screen.getByRole('tab', { name: 'Home', selected: true }),
  ).toBeOnTheScreen();
  await fireEvent.press(screen.getByRole('button', { name: 'Debug' }));
  expect(screen.getByRole('header', { name: 'Debug tools' })).toBeOnTheScreen();
});

test('opens a notification status in the signed-in stack and returns to the selected tab', async () => {
  const { session, appConfig, notification, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));

  await act(() =>
    notification.setState(
      { type: 'ride', id: 'ride-1', status: 'driver_arrived' },
      true,
    ),
  );
  expect(
    screen.getByRole('header', { name: 'Driver arrived' }),
  ).toBeOnTheScreen();
  expect(notification.getState()).toBeNull();
  const [header] = screen.container.queryAll(
    node =>
      node.type === 'RNSScreenStackHeaderConfig' && node.props.title === 'Ride',
  );
  expect(header.props.backTitle).toBe('Back');
  const statusScreen = screen.container
    .queryAll(
      node =>
        node.type === 'RNSScreen' &&
        typeof node.props.onHeaderBackButtonClicked === 'function',
    )
    .at(-1)!;
  await fireEvent(statusScreen, 'headerBackButtonClicked');
  expect(screen.getByRole('header', { name: 'Activity' })).toBeOnTheScreen();
  expect(screen.queryByRole('header', { name: 'Driver arrived' })).toBeNull();
});

test('opens a cold offer as soon as the driver stack mounts and drops it on sign-out', async () => {
  const { session, appConfig, notification, navigator } = setup();
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  notification.setState({ type: 'offer', id: 'offer-1' }, true);
  await render(navigator);
  expect(
    screen.getByRole('header', { name: 'Offer pending' }),
  ).toBeOnTheScreen();

  await act(() => session.getState().signedOut());
  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
  expect(screen.queryByRole('header', { name: 'Offer pending' })).toBeNull();
});

test('omits the Debug button from the Activity tab in development', async () => {
  jest.replaceProperty(runtime, '__DEV__', true);
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  expect(screen.getByRole('header', { name: 'Activity' })).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Debug' })).toBeNull();
});

test('leaves the bottom safe-area inset to the tab bar', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  const [contentArea] = screen.container.queryAll(
    node =>
      node.type === 'RNCSafeAreaView' &&
      node.props.accessibilityRole !== 'tablist',
  );
  expect(contentArea?.props.edges).toHaveProperty('bottom', 'off');
});

test('opens the store URL and disables the update button while opening', async () => {
  let resolveLink!: () => void;
  const open = jest.spyOn(Linking, 'openURL').mockImplementation(
    () =>
      new Promise(resolve => {
        resolveLink = resolve;
      }),
  );
  const { session, appConfig, navigator } = setup();
  session.getState().signedOut();
  appConfig.getState().setGate({ status: 'update_required', storeUrl });
  await render(navigator);
  expect(
    screen.getByRole('header', { name: 'Update required' }),
  ).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Debug' })).toBeNull();

  const update = () => screen.getByRole('button', { name: 'Open app store' });
  await fireEvent.press(update());
  expect(open).toHaveBeenCalledWith(storeUrl);
  expect(update()).toBeDisabled();
  expect(update()).toBeBusy();
  await fireEvent.press(update());
  expect(open).toHaveBeenCalledTimes(1);

  await act(() => resolveLink());
  expect(update()).toBeEnabled();
});

test('ignores a second update press before the loading state renders', async () => {
  let resolveLink!: () => void;
  const pending = new Promise<void>(resolve => {
    resolveLink = resolve;
  });
  const open = jest
    .spyOn(Linking, 'openURL')
    .mockClear()
    .mockReturnValue(pending);
  const { session, appConfig, navigator } = setup();
  session.getState().signedOut();
  appConfig.getState().setGate({ status: 'update_required', storeUrl });
  await render(navigator);

  const update = () => screen.getByRole('button', { name: 'Open app store' });
  await act(async () => {
    await fireEvent.press(update());
    expect(update()).toBeEnabled();
    await fireEvent.press(update());
  });
  expect(open).toHaveBeenCalledTimes(1);

  await act(() => resolveLink());
  await fireEvent.press(update());
  expect(open).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenLastCalledWith(storeUrl);
});

test('shows a retryable inline error if the store link fails', async () => {
  jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('unavailable'));
  const { session, appConfig, navigator } = setup();
  session.getState().signedOut();
  appConfig.getState().setGate({ status: 'update_required', storeUrl });
  await render(navigator);

  await fireEvent.press(screen.getByRole('button', { name: 'Open app store' }));
  expect(
    screen.getByText('Could not open the app store. Try again.'),
  ).toHaveProp('accessibilityLiveRegion', 'polite');
  expect(screen.getByRole('button', { name: 'Open app store' })).toBeEnabled();
});

test('replaces home with maintenance when the gate changes while signed in', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();

  await act(() => appConfig.getState().setGate({ status: 'maintenance' }));
  expect(screen.queryByRole('header', { name: 'Rider home' })).toBeNull();
  expect(
    screen.getByRole('header', { name: 'Under maintenance' }),
  ).toBeOnTheScreen();
  expect(
    screen.getByText(
      'Lern is temporarily unavailable. Please try again later.',
    ),
  ).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Debug' })).toBeNull();
});

test.each([true, false])(
  'shows Debug on login and both homes when __DEV__ is %s',
  async isDev => {
    jest.replaceProperty(runtime, '__DEV__', isDev);
    const { session, appConfig, navigator } = setup();
    session.getState().signedOut();
    appConfig.getState().setGate({ status: 'ok' });
    await render(navigator);

    const checkDebug = () => {
      const button = screen.queryByRole('button', { name: 'Debug' });
      if (isDev) expect(button).toBeOnTheScreen();
      else expect(button).toBeNull();
    };
    expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
    checkDebug();
    await act(() => session.getState().signedIn(me('rider')));
    checkDebug();
    await act(() => session.getState().signedIn(me('driver')));
    checkDebug();
  },
);

test('opens Debug and drops it from the stack when the session changes', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedOut();
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);

  await fireEvent.press(screen.getByRole('button', { name: 'Debug' }));
  expect(screen.getByRole('header', { name: 'Debug tools' })).toBeOnTheScreen();
  expect(
    screen.container
      .queryAll(node => node.type === 'RNSScreenStackHeaderConfig')
      .map(header => header.props.backTitle),
  ).toContain('Back');

  await act(() => session.getState().signedIn(me('driver')));
  expect(screen.queryByRole('header', { name: 'Debug tools' })).toBeNull();
  expect(
    screen.getByRole('header', { name: 'Application under review' }),
  ).toBeOnTheScreen();
});

test('updates the screen background from the light to the dark token', async () => {
  const ColorSchemeContext = createContext<'light' | 'dark'>('light');
  mockColorScheme.mockImplementation(function useTestColorScheme() {
    return useContext(ColorSchemeContext);
  });
  const { session, appConfig, navigator } = setup();
  session.getState().signedOut();
  appConfig.getState().setGate({ status: 'ok' });
  const withScheme = (scheme: 'light' | 'dark') => (
    <ColorSchemeContext.Provider value={scheme}>
      {navigator}
    </ColorSchemeContext.Provider>
  );
  const { rerender } = await render(withScheme('light'));

  const background = () => {
    const [area] = screen.container.queryAll(
      node => node.type === 'RNCSafeAreaView',
    );
    return StyleSheet.flatten(area?.props.style)?.backgroundColor;
  };
  expect(background()).toBe(themes.light.background);

  await rerender(withScheme('dark'));
  expect(background()).toBe(themes.dark.background);
});

test('closing the protected stack also dismisses an open modal across unlock', async () => {
  const { session, security, appConfig, navigator } = setup(
    true,
    <Modal visible>
      <Text>Ride detail modal</Text>
    </Modal>,
  );
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('button', { name: 'Debug' }));
  expect(screen.getByText('Ride detail modal')).toBeOnTheScreen();
  await act(() => security.getState().update({ enabled: true, locked: true }));
  expect(screen.queryByText('Ride detail modal')).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Unlock' }));
  expect(screen.getByText('Application under review')).toBeOnTheScreen();
  expect(screen.queryByText('Ride detail modal')).toBeNull();
});

test('drops an open Debug route when a different driver signs in', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('button', { name: 'Debug' }));
  expect(screen.getByText('Debug tools')).toBeOnTheScreen();
  await act(() =>
    session.getState().signedIn({ ...me('driver'), id: 'second-driver' }),
  );
  expect(screen.queryByText('Debug tools')).toBeNull();
});

test('tab activation, form buttons and keyboard edits all report interaction', async () => {
  const { session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  const interact = jest.fn(() => true);
  await render(
    <InteractionContext.Provider value={interact}>
      {navigator}
    </InteractionContext.Provider>,
  );
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  expect(interact).toHaveBeenCalledTimes(1);
  await fireEvent.press(appLockSwitch());
  expect(interact).toHaveBeenCalledTimes(2);
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '1');
  expect(interact).toHaveBeenCalledTimes(3);
});

test('lock countdown resumes from the remaining wait and permits signing out', async () => {
  jest.useFakeTimers();
  try {
    const { core, session, security, appConfig, navigator } = setup();
    session.getState().signedIn(me('rider'));
    appConfig.getState().setGate({ status: 'ok' });
    security.getState().update({ enabled: true, locked: true });
    let remaining = 2250;
    core.pinWaitMs = () => remaining;
    const view = await render(navigator);
    const timer = () => screen.getByText(/Try again in/);
    expect(timer()).toHaveTextContent(/3s/);
    await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
    expect(core.signOut).toHaveBeenCalledTimes(1);
    await view.unmount();
    remaining = 750;
    await render(navigator);
    expect(timer()).toHaveTextContent(/1s/);
    expect(screen.getByLabelText('6-digit PIN')).toHaveProp('editable', false);
    remaining = 0;
    await act(() => jest.advanceTimersByTime(1000));
    expect(screen.getByLabelText('6-digit PIN')).toHaveProp('editable', true);
  } finally {
    jest.useRealTimers();
  }
});

test('a storage rejection keeps enrollment open and a double press writes once', async () => {
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  let reject!: (reason: Error) => void;
  core.enableLock.mockImplementationOnce(
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  await fireEvent.press(appLockSwitch());
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.changeText(screen.getByLabelText('Confirm PIN'), '123456');
  const save = () => screen.getByRole('button', { name: 'Save PIN' });
  await act(async () => {
    await fireEvent.press(save());
    await fireEvent.press(save());
  });
  expect(core.enableLock).toHaveBeenCalledTimes(1);
  expect(save()).toBeBusy();
  await act(() => reject(new Error('Storage unavailable')));
  expect(save()).toBeEnabled();
  expect(
    screen.getByText('Something went wrong. Try again.'),
  ).toBeOnTheScreen();
});

test('denies the button and text callbacks when the interaction expires', async () => {
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  const interact = jest.fn(() => true);
  await render(
    <InteractionContext.Provider value={interact}>
      {navigator}
    </InteractionContext.Provider>,
  );
  interact.mockReturnValue(false);
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  expect(screen.getByText('Rider home')).toBeOnTheScreen();
  interact.mockReturnValue(true);
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  await fireEvent.press(appLockSwitch());
  const field = screen.getByLabelText('6-digit PIN');
  interact.mockReturnValue(false);
  await fireEvent.changeText(field, '123456');
  expect(field.props.value).toBe('');
  interact.mockReturnValue(true);
  await fireEvent.changeText(field, '123456');
  await fireEvent.changeText(screen.getByLabelText('Confirm PIN'), '123456');
  interact.mockReturnValue(false);
  await fireEvent.press(screen.getByRole('button', { name: 'Save PIN' }));
  expect(core.enableLock).not.toHaveBeenCalled();
});

test('wires driver ride step and cancellation to core', async () => {
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('driver'));
  appConfig.getState().setGate({ status: 'ok' });
  core.stores.driverMode.setState({
    availability: 'on_trip',
    verification: 'verified',
  });
  core.stores.connection.getState().setConnected(true);
  const activeRide = core.stores.activeRide;
  const ride = {
    id: 'ride-1',
    status: 'driver_assigned',
    version: 1,
    vehicleType: 'remork',
    pickup: { lat: 11.55, lng: 104.92 },
    dropoff: { lat: 11.54, lng: 104.92 },
    fare: { amountMinor: 12_000, currency: 'KHR' },
  } as const;
  activeRide.getState().applyRide(ride, 'driver');
  core.step.mockImplementationOnce(async () => {
    activeRide
      .getState()
      .applyRide({ ...ride, status: 'driver_arrived', version: 2 }, 'driver');
  });
  core.cancel.mockImplementationOnce(async () => {
    activeRide
      .getState()
      .applyRide({ ...ride, status: 'cancelled', version: 3 }, 'driver');
  });
  await render(navigator);

  await fireEvent.press(
    screen.getByRole('button', { name: 'Arrived at pickup' }),
  );
  expect(core.step).toHaveBeenCalledWith(ride.id, 'arrive');
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel ride' }));
  await fireEvent.press(screen.getByRole('radio', { name: 'Other' }));
  await fireEvent.press(
    screen.getByRole('button', { name: 'Confirm cancellation' }),
  );
  expect(core.cancel).toHaveBeenCalledWith(ride.id, 'other');
  expect(
    screen.getByRole('header', { name: 'Ride cancelled' }),
  ).toBeOnTheScreen();
});

const riderTrip = {
  id: 'ride-rider',
  status: 'driver_assigned',
  version: 1,
  vehicleType: 'remork',
  pickup: { lat: 11.55, lng: 104.92 },
  dropoff: { lat: 11.54, lng: 104.92 },
  fare: { amountMinor: 12_000, currency: 'KHR' },
} as const;

function riderWithActiveTrip() {
  const result = setup();
  result.session.getState().signedIn(me('rider'));
  result.appConfig.getState().setGate({ status: 'ok' });
  result.core.stores.connection.getState().setConnected(true);
  result.core.stores.activeRide.getState().applyRide(riderTrip, 'rider');
  return result;
}

test('wires rider cancellation to core with a reason and retry key', async () => {
  const { core, navigator } = riderWithActiveTrip();
  core.cancel.mockImplementationOnce(async () => {
    core.stores.activeRide
      .getState()
      .applyRide({ ...riderTrip, status: 'cancelled', version: 2 }, 'rider');
  });
  await render(navigator);
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel ride' }));
  await fireEvent.press(
    screen.getByRole('radio', { name: 'Driver not moving' }),
  );
  await fireEvent.press(
    screen.getByRole('button', { name: 'Confirm cancellation' }),
  );
  expect(core.cancel).toHaveBeenCalledWith(
    riderTrip.id,
    'driver_not_moving',
    expect.any(String),
  );
  expect(
    screen.getByRole('header', { name: 'Ride cancelled' }),
  ).toBeOnTheScreen();
});

test('opens the protected live ride map with current pins and a back header', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const announce = jest
    .spyOn(AccessibilityInfo, 'announceForAccessibility')
    .mockClear();
  const { core, navigator } = riderWithActiveTrip();
  core.stores.activeRide.getState().applyPosition({
    lat: 11.57,
    lng: 104.93,
    rideId: riderTrip.id,
    recordedAt: '2026-11-26T00:00:00Z',
  });
  await render(navigator);
  await fireEvent.press(
    screen.getByRole('button', { name: 'Open live ride map' }),
  );
  const [header] = screen.container.queryAll(
    node =>
      node.type === 'RNSScreenStackHeaderConfig' &&
      node.props.title === 'Live ride map',
  );
  expect(header.props.backTitle).toBe('Back');
  const map = screen.getByLabelText('Live ride map');
  expect(map).toHaveProp('scrollEnabled', true);
  expect(
    screen.getAllByTestId('map-marker').map(pin => pin.props.title),
  ).toEqual(['Pickup', 'Dropoff', 'Driver']);
  await act(() =>
    core.stores.activeRide
      .getState()
      .applyRide(
        { ...riderTrip, status: 'driver_arrived', version: 2 },
        'rider',
      ),
  );
  expect(announce.mock.calls).toEqual([['Driver arrived']]);
  await act(() =>
    core.stores.activeRide
      .getState()
      .applyRide({ ...riderTrip, status: 'completed', version: 3 }, 'rider'),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Back to ride' }));
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByLabelText('Live ride map')).toBeNull();
  expect(
    screen.getByRole('button', { name: 'Book another ride' }),
  ).toBeOnTheScreen();
  expect(announce.mock.calls).toEqual([['Driver arrived'], ['Ride completed']]);
});

test('announces a stale driver location once while the ride map is open', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const announce = jest
    .spyOn(AccessibilityInfo, 'announceForAccessibility')
    .mockClear();
  const { core, navigator } = riderWithActiveTrip();
  await render(navigator);
  await fireEvent.press(
    screen.getByRole('button', { name: 'Open live ride map' }),
  );
  await act(() =>
    core.stores.activeRide.getState().applyConnectivity({
      rideId: riderTrip.id,
      stale: true,
      lastSeenAt: '2026-11-26T00:00:00Z',
    }),
  );
  const message =
    'Driver location hasn’t updated recently. Trying to reconnect.';
  expect(screen.getByRole('alert', { name: message })).toBeOnTheScreen();
  expect(announce.mock.calls).toEqual([[message]]);
});

test('keeps an ended rider ride dismissed after locking and unlocking', async () => {
  const { core, security, navigator } = riderWithActiveTrip();
  core.stores.activeRide
    .getState()
    .applyRide({ ...riderTrip, status: 'completed', version: 2 }, 'rider');
  await render(navigator);
  await fireEvent.press(
    screen.getByRole('button', { name: 'Book another ride' }),
  );
  expect(
    screen.getByRole('button', { name: 'Get fare quote' }),
  ).toBeOnTheScreen();

  await act(() => security.getState().update({ enabled: true, locked: true }));
  await fireEvent.changeText(screen.getByLabelText('6-digit PIN'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Unlock' }));

  expect(core.unlock).toHaveBeenCalledWith('123456');
  expect(
    screen.queryByRole('button', { name: 'Book another ride' }),
  ).toBeNull();
  expect(
    screen.getByRole('button', { name: 'Get fare quote' }),
  ).toBeOnTheScreen();
});

test('translates tabs, pushed headers and driver tabs from Account in Khmer and back to English', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const rideId = '00000000-0000-4000-8000-000000000001';
  const { core, session, navigator } = riderWithActiveTrip();
  core.api.rideHistory.mockResolvedValue({
    items: [historyItem(rideId)],
    nextCursor: null,
  });
  core.api.receipt.mockResolvedValue(receiptFor(rideId));
  await render(
    <LanguageScope language={core.stores.language}>
      {navigator}
    </LanguageScope>,
  );

  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  await fireEvent.press(screen.getByRole('radio', { name: 'ខ្មែរ' }));
  expect(screen.getByRole('tab', { name: 'ទំព័រដើម' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'សកម្មភាព' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'គណនី' })).toBeOnTheScreen();

  await fireEvent.press(screen.getByRole('tab', { name: 'ទំព័រដើម' }));
  await fireEvent.press(
    screen.getByRole('button', { name: 'បើកផែនទីបង្ហាញការធ្វើដំណើរផ្ទាល់' }),
  );
  expect(headerConfigs()).toContainEqual(
    expect.objectContaining({
      title: 'ផែនទីបង្ហាញការធ្វើដំណើរផ្ទាល់',
      backTitle: 'ត្រឡប់ក្រោយ',
    }),
  );
  await fireEvent(lastBackButton(), 'headerBackButtonClicked');

  await fireEvent.press(screen.getByRole('tab', { name: 'សកម្មភាព' }));
  await fireEvent.press(
    await screen.findByRole('button', { name: /5,000 ៛/ }),
  );
  expect(headerConfigs()).toContainEqual(
    expect.objectContaining({
      title: 'បង្កាន់ដៃ',
      backTitle: 'ត្រឡប់ក្រោយ',
    }),
  );
  await fireEvent(lastBackButton(), 'headerBackButtonClicked');

  await fireEvent.press(screen.getByRole('tab', { name: 'គណនី' }));
  await fireEvent.press(screen.getByRole('radio', { name: 'English' }));
  expect(screen.getByRole('tab', { name: 'Home' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Activity' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Account' })).toBeOnTheScreen();

  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  await fireEvent.press(
    screen.getByRole('button', { name: /Completed, Remork/ }),
  );
  expect(headerConfigs()).toContainEqual(
    expect.objectContaining({ title: 'Receipt', backTitle: 'Back' }),
  );
  await fireEvent(lastBackButton(), 'headerBackButtonClicked');

  await fireEvent.press(screen.getByRole('tab', { name: 'Home' }));
  await fireEvent.press(
    screen.getByRole('button', { name: 'Open live ride map' }),
  );
  expect(headerConfigs()).toContainEqual(
    expect.objectContaining({ title: 'Live ride map', backTitle: 'Back' }),
  );
  await fireEvent(lastBackButton(), 'headerBackButtonClicked');

  await act(() => session.getState().signedIn(me('driver')));
  expect(
    screen.getByRole('header', { name: 'Application under review' }),
  ).toBeOnTheScreen();
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
  await fireEvent.press(screen.getByRole('radio', { name: 'ខ្មែរ' }));
  expect(screen.getByRole('tab', { name: 'ទំព័រដើម' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'ចំណូល' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'គណនី' })).toBeOnTheScreen();
  await fireEvent.press(screen.getByRole('radio', { name: 'English' }));
  expect(screen.getByRole('tab', { name: 'Home' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Earnings' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Account' })).toBeOnTheScreen();
});

test('keeps the live ride map across a same-role refresh and returns with Back to ride', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const { core, session, navigator } = riderWithActiveTrip();
  await render(navigator);
  await fireEvent.press(
    screen.getByRole('button', { name: 'Open live ride map' }),
  );
  expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();

  await act(() => session.getState().signedIn(me('rider')));

  expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();
  expect(screen.queryByRole('header', { name: 'Rider home' })).toBeNull();
  await act(() =>
    core.stores.activeRide
      .getState()
      .applyRide({ ...riderTrip, status: 'completed', version: 2 }, 'rider'),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Back to ride' }));
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByLabelText('Live ride map')).toBeNull();
});

test('drops the map on a role refresh to dual roles and restores Rider home on refresh back', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const { session, navigator } = riderWithActiveTrip();
  await render(navigator);
  await fireEvent.press(
    screen.getByRole('button', { name: 'Open live ride map' }),
  );
  expect(screen.getByLabelText('Live ride map')).toBeOnTheScreen();

  await act(() => session.getState().signedIn(me('rider', 'driver')));

  expect(screen.queryByLabelText('Live ride map')).toBeNull();
  expect(screen.queryByRole('header', { name: 'Live ride map' })).toBeNull();
  expect(
    screen.getByRole('header', { name: 'Application under review' }),
  ).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Home' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Earnings' })).toBeOnTheScreen();
  expect(screen.getByRole('tab', { name: 'Account' })).toBeOnTheScreen();
  expect(screen.queryByRole('tab', { name: 'Activity' })).toBeNull();

  await act(() => session.getState().signedIn(me('rider')));

  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByLabelText('Live ride map')).toBeNull();
  expect(screen.getByRole('tab', { name: 'Activity' })).toBeOnTheScreen();
});

test('keeps DisablePin busy, ignores Cancel and rejects a wrong PIN before turning the lock off', async () => {
  const { core, security, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  security.getState().update({ enabled: true });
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
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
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

test('opens driver and rider receipts from dual-role Earnings and handles rating busy, rejection and already rated', async () => {
  jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse('2026-11-21T12:00:00.000Z'));
  const { core, session, appConfig, navigator } = setup();
  const driverRideId = '00000000-0000-4000-8000-000000000011';
  const riderRideId = '00000000-0000-4000-8000-000000000012';
  core.api.rideHistory.mockImplementation(async as => ({
    items: [historyItem(as === 'driver' ? driverRideId : riderRideId)],
    nextCursor: null,
  }));
  core.api.receipt.mockImplementation(async rideId =>
    receiptFor(
      rideId,
      rideId === driverRideId
        ? { commission: khr(850), earnings: khr(4150) }
        : null,
    ),
  );
  session.getState().signedIn(me('rider', 'driver'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  expect(screen.queryByRole('tab', { name: 'Activity' })).toBeNull();
  await fireEvent.press(screen.getByRole('tab', { name: 'Earnings' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Your rides' }));
  expect(core.api.rideHistory).toHaveBeenLastCalledWith('rider');
  await fireEvent.press(
    await screen.findByRole('button', { name: /Completed, Remork/ }),
  );
  expect(core.api.receipt).toHaveBeenLastCalledWith(riderRideId);
  expect(headerConfigs()).toContainEqual(
    expect.objectContaining({ title: 'Receipt', backTitle: 'Back' }),
  );
  await fireEvent(lastBackButton(), 'headerBackButtonClicked');
  await fireEvent(lastBackButton(), 'headerBackButtonClicked');
  await fireEvent.press(screen.getByRole('button', { name: 'Your trips' }));
  expect(core.api.rideHistory).toHaveBeenLastCalledWith('driver');
  await fireEvent.press(
    await screen.findByRole('button', { name: /Completed, Remork/ }),
  );
  expect(core.api.receipt).toHaveBeenLastCalledWith(driverRideId);
  expect(screen.getByText('4,150 ៛')).toBeOnTheScreen();

  let fail: ((reason: unknown) => void) | undefined;
  let settled = false;
  core.api.rate.mockImplementationOnce(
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
  expect(core.api.rate).toHaveBeenCalledTimes(1);
  expect(core.api.rate).toHaveBeenCalledWith(driverRideId, { stars: 1 });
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

  core.api.rate.mockRejectedValueOnce(
    new ApiError(409, { code: 'ALREADY_RATED' }),
  );
  await fireEvent.press(sendRating());
  expect(core.api.rate).toHaveBeenCalledTimes(2);
  expect(screen.getByText('You already rated this ride.')).toBeOnTheScreen();
  expect(screen.queryByRole('adjustable')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send rating' })).toBeNull();
});

test('a pull to refresh wins over a rejecting page-two fetch', async () => {
  jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse('2026-11-21T12:00:00.000Z'));
  const { core, session, appConfig, navigator } = setup();
  const pageTwo = deferredPage();
  const refreshed = deferredPage();
  core.api.rideHistory
    .mockResolvedValueOnce({
      items: [historyItem('00000000-0000-4000-8000-000000000001')],
      nextCursor: 'page-2',
    })
    .mockReturnValueOnce(pageTwo.promise)
    .mockReturnValueOnce(refreshed.promise);
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  await screen.findByRole('button', { name: /Completed, Remork/ });
  await reachListEnd();
  try {
    await pullHistoryRefresh();
    expect(historyList().props.refreshControl.props.refreshing).toBe(true);
    expect(core.api.rideHistory.mock.calls).toEqual([
      ['rider'],
      ['rider', 'page-2'],
      ['rider'],
    ]);
    await act(async () => {
      pageTwo.reject(new ApiError(500, null));
    });
    expect(screen.queryByText('Could not load more rides.')).toBeNull();
    expect(screen.queryByText('Offline')).toBeNull();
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
    expect(historyList().props.refreshControl.props.refreshing).toBe(false);
  } finally {
    if (!pageTwo.settled()) pageTwo.resolve({ items: [], nextCursor: null });
    if (!refreshed.settled()) refreshed.resolve({ items: [], nextCursor: null });
  }
});

test('a tab refocus refresh wins over a page-two network failure', async () => {
  const { core, session, appConfig, navigator } = setup();
  const pageTwo = deferredPage();
  const refreshed = deferredPage();
  core.api.rideHistory
    .mockResolvedValueOnce({
      items: [historyItem('00000000-0000-4000-8000-000000000001')],
      nextCursor: 'page-2',
    })
    .mockReturnValueOnce(pageTwo.promise)
    .mockReturnValueOnce(refreshed.promise);
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  await screen.findByRole('button', { name: /Completed, Remork/ });
  await reachListEnd();
  try {
    await fireEvent.press(screen.getByRole('tab', { name: 'Home' }));
    await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
    expect(core.api.rideHistory.mock.calls).toEqual([
      ['rider'],
      ['rider', 'page-2'],
      ['rider'],
    ]);
    expect(historyList().props.refreshControl.props.refreshing).toBe(true);
    await act(async () => {
      pageTwo.reject(new ApiError(0, null));
    });
    expect(screen.queryByText('Offline')).toBeNull();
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
    expect(screen.queryByText('Offline')).toBeNull();
  } finally {
    if (!pageTwo.settled()) pageTwo.resolve({ items: [], nextCursor: null });
    if (!refreshed.settled()) refreshed.resolve({ items: [], nextCursor: null });
  }
});

test.each(['resolves', 'rejects'] as const)(
  'ignores a late page-two fetch that %s after a refresh failure', async outcome => {
    const { core, session, appConfig, navigator } = setup();
    const pageTwo = deferredPage();
    core.api.rideHistory
      .mockResolvedValueOnce({
        items: [historyItem('00000000-0000-4000-8000-000000000001')],
        nextCursor: 'page-2',
      })
      .mockReturnValueOnce(pageTwo.promise)
      .mockRejectedValueOnce(new ApiError(500, null));
    session.getState().signedIn(me('rider'));
    appConfig.getState().setGate({ status: 'ok' });
    await render(navigator);
    await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
    await screen.findByRole('button', { name: /Completed, Remork/ });
    await reachListEnd();
    try {
      await pullHistoryRefresh();
      expect(screen.getByText('Could not load your rides.')).toBeOnTheScreen();
      expect(screen.queryByText('Could not load more rides.')).toBeNull();
      await act(async () => {
        if (outcome === 'resolves')
          pageTwo.resolve({
            items: [
              historyItem('00000000-0000-4000-8000-000000000002', {
                status: 'cancelled',
                vehicleType: 'moto',
              }),
            ],
            nextCursor: null,
          });
        else pageTwo.reject(new ApiError(500, null));
      });
      expect(
        screen.getByRole('button', { name: /Completed, Remork/ }),
      ).toBeOnTheScreen();
      expect(
        screen.queryByRole('button', { name: /Cancelled, Motorbike/ }),
      ).toBeNull();
      expect(screen.getByText('Could not load your rides.')).toBeOnTheScreen();
      expect(screen.queryByText('Could not load more rides.')).toBeNull();
      expect(screen.queryByText('Offline')).toBeNull();
    } finally {
      if (!pageTwo.settled()) pageTwo.resolve({ items: [], nextCursor: null });
    }
  },
);

test('asks before signing out from Account and retries after a rejected sign-out', async () => {
  const alert = jest.spyOn(Alert, 'alert');
  const { core, session, appConfig, navigator } = setup();
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Account' }));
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
    session.getState().signedOut();
  });
  await fireEvent.press(signOutButton());
  const [, retry] = alertButtons();
  await act(async () => retry.onPress?.());
  expect(core.signOut).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
});

test.each(['loaded', 'resolves late', 'rejects late'] as const)(
  'clears the User A receipt (%s) on sign-out and starts User B cleanly', async mode => {
    const { core, session, appConfig, navigator } = setup();
    const rideId = '00000000-0000-4000-8000-000000000001';
    const receipt = deferredReceipt();
    core.api.rideHistory.mockResolvedValue({
      items: [historyItem(rideId)],
      nextCursor: null,
    });
    if (mode === 'loaded') core.api.receipt.mockResolvedValue(receiptFor(rideId));
    else core.api.receipt.mockReturnValue(receipt.promise);
    session.getState().signedIn(me('rider'));
    appConfig.getState().setGate({ status: 'ok' });
    await render(navigator);
    await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
    await fireEvent.press(
      await screen.findByRole('button', { name: /Completed, Remork/ }),
    );
    if (mode === 'loaded') {
      expect(
        screen.getByText('21 November 2026, 00:00'),
      ).toBeOnTheScreen();
    } else {
      expect(screen.getByText('Loading receipt…')).toBeOnTheScreen();
    }
    try {
      await act(() => session.getState().signedOut());
      expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
      expect(
        headerConfigs().some(header => header.title === 'Receipt'),
      ).toBe(false);
      if (mode !== 'loaded') {
        await act(async () => {
          if (mode === 'resolves late')
            receipt.resolve(receiptFor(rideId));
          else receipt.reject(new ApiError(500, null));
        });
        expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();
        expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
        expect(screen.queryByText('Could not load the receipt.')).toBeNull();
        expect(screen.queryByText('Offline')).toBeNull();
      }
    } finally {
      if (!receipt.settled()) receipt.resolve(receiptFor(rideId));
    }
    await act(() =>
      session
        .getState()
        .signedIn({ ...me('rider'), id: 'u-2', phone: '+85512345679' }),
    );
    expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
    expect(
      headerConfigs().some(header => header.title === 'Receipt'),
    ).toBe(false);
    expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
  },
);

test('signing out from the lock screen clears the receipt for the next account', async () => {
  const { core, security, session, appConfig, navigator } = setup();
  const rideId = '00000000-0000-4000-8000-000000000001';
  core.api.rideHistory.mockResolvedValue({
    items: [historyItem(rideId)],
    nextCursor: null,
  });
  core.api.receipt.mockResolvedValue(receiptFor(rideId));
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  await fireEvent.press(
    await screen.findByRole('button', { name: /Completed, Remork/ }),
  );
  expect(screen.getByText('21 November 2026, 00:00')).toBeOnTheScreen();

  await act(() => security.getState().update({ enabled: true, locked: true }));
  expect(screen.getByRole('header', { name: 'App locked' })).toBeOnTheScreen();
  expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(false);
  core.signOut.mockImplementationOnce(async () => {
    security.getState().update({ enabled: false, locked: false, waitMs: 0 });
    session.getState().signedOut();
  });
  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  expect(core.signOut).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('Phone number')).toBeOnTheScreen();

  await act(() =>
    session
      .getState()
      .signedIn({ ...me('rider'), id: 'u-2', phone: '+85512345679' }),
  );
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
  expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(false);
});

test('a direct account switch on the same role drops the Receipt and resets to the new home', async () => {
  const { core, session, appConfig, navigator } = setup();
  const rideId = '00000000-0000-4000-8000-000000000001';
  core.api.rideHistory.mockResolvedValue({
    items: [historyItem(rideId)],
    nextCursor: null,
  });
  core.api.receipt.mockResolvedValue(receiptFor(rideId));
  session.getState().signedIn(me('rider'));
  appConfig.getState().setGate({ status: 'ok' });
  await render(navigator);
  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  await fireEvent.press(
    await screen.findByRole('button', { name: /Completed, Remork/ }),
  );
  expect(screen.getByText('21 November 2026, 00:00')).toBeOnTheScreen();

  await act(() =>
    session
      .getState()
      .signedIn({ ...me('rider'), id: 'u-2', phone: '+85512345679' }),
  );
  expect(screen.getByRole('header', { name: 'Rider home' })).toBeOnTheScreen();
  expect(screen.queryByText('21 November 2026, 00:00')).toBeNull();
  expect(headerConfigs().some(header => header.title === 'Receipt')).toBe(false);
  expect(
    screen.getByRole('tab', { name: 'Home', selected: true }),
  ).toBeOnTheScreen();
});
