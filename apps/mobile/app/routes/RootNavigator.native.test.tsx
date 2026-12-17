import { fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { Text } from 'react-native';
import type { TabSelectedEvent } from 'react-native-screens';
import { createStore } from 'zustand/vanilla';
import type { NotificationTarget } from '../boot/core';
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
