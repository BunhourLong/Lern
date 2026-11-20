import {
  DarkTheme,
  DefaultTheme,
  NavigationContainer,
  useNavigationContainerRef,
} from '@react-navigation/native';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { useTheme } from '@theme';
import type { Core } from '../boot/core';
import { InteractionContext } from '../hooks/use-interaction';
import { useT } from '../i18n';
import {
  AppPinContainer,
  type PinActions,
} from '../screens/AppPin/AppPinContainer';
import DriverApplyContainer from '../screens/DriverApply/DriverApplyContainer';
import LoginContainer from '../screens/Login/LoginContainer';
import OtpContainer from '../screens/Otp/OtpContainer';
import type { DriverStatusActions } from '../screens/DriverStatus/DriverStatusContainer';
import ReceiptContainer from '../screens/Receipt/ReceiptContainer';
import RideHistoryContainer from '../screens/RideHistory/RideHistoryContainer';
import type { RiderBookingActions } from '../screens/RiderBooking/RiderBookingContainer';
import RiderRideMapContainer from '../screens/RiderRideMap/RiderRideMapContainer';
import RouteMessageContainer from '../screens/RouteMessage/RouteMessageContainer';
import RouteMessageScreen from '../screens/RouteMessage/RouteMessageScreen';
import { type RootStackParams, Stack } from './index';
import { rootRoute } from './root-route';
import { PrivacyFrame } from './PrivacyFrame';
import { RoleTabs } from './RoleTabs';

type Props = Pick<
  DriverStatusActions,
  'requestLocationPermission' | 'refreshLocationPermission'
> & {
  getCurrentLocation: RiderBookingActions['getCurrentLocation'];
  core: PinActions &
    Pick<
      Core,
      | 'setOnline'
      | 'refreshAvailability'
      | 'accept'
      | 'decline'
      | 'step'
      | 'cancel'
      | 'book'
    > & {
      queue: Pick<Core['queue'], 'pending'> &
        Partial<Pick<Core['queue'], 'subscribeSteps'>>;
      stores: Pick<
        Core['stores'],
        | 'session'
        | 'appConfig'
        | 'notification'
        | 'security'
        | 'driverMode'
        | 'connection'
        | 'activeRide'
        | 'language'
      >;
      api: Pick<
        Core['api'],
        'requestOtp' | 'quote' | 'rideHistory' | 'receipt' | 'rate' | 'earnings'
      >;
      signIn: Core['signIn'];
      becomeDriver: Core['becomeDriver'];
    };
  debug: ReactNode;
  foreground?: boolean;
};

export function RootNavigator({
  core,
  getCurrentLocation,
  requestLocationPermission,
  refreshLocationPermission,
  debug,
  foreground = true,
}: Props) {
  const session = useStore(core.stores.session);
  const gate = useStore(core.stores.appConfig, state => state.gate);
  const notifications = core.stores.notification;
  const notification = useStore(notifications);
  const route = rootRoute(session, gate);
  const signedIn = route === 'rider' || route === 'driver';
  const locked = useStore(core.stores.security, state => state.locked);
  const protectedRoutes = signedIn && !locked;
  const pendingAction = useRef<(() => void) | undefined>(undefined);
  const navigationRef = useNavigationContainerRef<RootStackParams>();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (
      ready &&
      foreground &&
      signedIn &&
      !locked &&
      notification &&
      notifications.getState() === notification
    ) {
      notifications.setState(null, true);
      navigationRef.navigate('NotificationStatus', notification);
    }
  }, [
    navigationRef,
    notification,
    notifications,
    ready,
    signedIn,
    locked,
    foreground,
  ]);

  useEffect(() => {
    if (!foreground && pendingAction.current) {
      pendingAction.current = undefined;
      if (navigationRef.getCurrentRoute()?.name === 'ConfirmPin')
        navigationRef.goBack();
    }
  }, [foreground, navigationRef]);
  const requireAuth = (action: () => void) => {
    if (!core.stores.security.getState().enabled) return action();
    pendingAction.current = action;
    navigationRef.navigate('ConfirmPin');
  };
  const { colors, dark } = useTheme();
  const t = useT();
  const base = dark ? DarkTheme : DefaultTheme;
  const theme = {
    ...base,
    colors: {
      primary: colors.primary,
      background: colors.background,
      card: colors.surface,
      text: colors.text,
      border: colors.border,
      notification: colors.danger,
    },
  };
  const showDebug = __DEV__ && (route === 'login' || protectedRoutes);
  const storeUrl =
    gate?.status === 'update_required' ? gate.storeUrl : undefined;

  return (
    <NavigationContainer
      theme={theme}
      ref={navigationRef}
      onReady={() => setReady(true)}
    >
      <Stack.Navigator screenOptions={screenOptions} screenLayout={routeLayout}>
        {route === 'login' && (
          <Stack.Group>
            <Stack.Screen
              name="login"
              options={{ headerShown: true, title: t('route.login.title') }}
            >
              {({ navigation }) => (
                <LoginContainer
                  requestOtp={core.api.requestOtp}
                  onSent={params => navigation.navigate('Otp', params)}
                  onDebug={
                    showDebug ? () => navigation.navigate('Debug') : undefined
                  }
                />
              )}
            </Stack.Screen>
            <Stack.Screen
              name="Otp"
              options={{
                headerShown: true,
                title: t('otp.title'),
                headerBackTitle: t('route.back'),
              }}
            >
              {({ route: { params } }) => (
                <OtpContainer
                  {...params}
                  requestOtp={core.api.requestOtp}
                  signIn={core.signIn}
                />
              )}
            </Stack.Screen>
          </Stack.Group>
        )}
        {signedIn && locked && (
          <Stack.Screen
            name="AppLock"
            options={{ animation: 'none', gestureEnabled: false }}
          >
            {() => (
              <InteractionContext.Provider value={() => foreground}>
                <AppPinContainer mode="unlock" core={core} />
              </InteractionContext.Provider>
            )}
          </Stack.Screen>
        )}
        {protectedRoutes && (
          <Stack.Group navigationKey={`${route}:${session.me?.id}`}>
            <Stack.Screen name={route}>
              {({ navigation }) => (
                <RoleTabs
                  role={route}
                  riderBooking={{
                    activeRide: core.stores.activeRide,
                    appConfig: core.stores.appConfig,
                    connection: core.stores.connection,
                    quote: core.api.quote,
                    book: core.book,
                    cancel: core.cancel,
                    getCurrentLocation,
                  }}
                  loadRideHistory={core.api.rideHistory}
                  loadEarnings={core.api.earnings}
                  showRiderHistory={
                    session.me?.roles.includes('rider') ?? false
                  }
                  onOpenHistory={as =>
                    navigation.navigate('RideHistory', { as })
                  }
                  driverStatus={{
                    driverMode: core.stores.driverMode,
                    connection: core.stores.connection,
                    activeRide: core.stores.activeRide,
                    setOnline: core.setOnline,
                    refreshAvailability: core.refreshAvailability,
                    accept: core.accept,
                    decline: core.decline,
                    step: core.step,
                    cancel: core.cancel,
                    pendingSteps: () => core.queue.pending().steps,
                    subscribePendingSteps: core.queue.subscribeSteps,
                    requestLocationPermission,
                    refreshLocationPermission,
                  }}
                  onOpenRideMap={() => navigation.navigate('RiderRideMap')}
                  settings={{
                    language: core.stores.language,
                    security: core.stores.security,
                    signOut: core.signOut,
                    onEnroll: () => navigation.navigate('EnrollPin'),
                    onDisableLock: () => navigation.navigate('DisablePin'),
                  }}
                  onApply={() => navigation.navigate('DriverApply')}
                  onOpenReceipt={rideId =>
                    navigation.navigate('Receipt', { rideId })
                  }
                  onDebug={
                    showDebug
                      ? () => requireAuth(() => navigation.navigate('Debug'))
                      : undefined
                  }
                />
              )}
            </Stack.Screen>
            <Stack.Screen
              name="RiderRideMap"
              options={{
                headerShown: true,
                title: t('riderRide.mapTitle'),
                headerBackTitle: t('route.back'),
              }}
            >
              {({ navigation }) => (
                <RiderRideMapContainer
                  activeRide={core.stores.activeRide}
                  onDone={navigation.goBack}
                />
              )}
            </Stack.Screen>
            <Stack.Screen
              name="DriverApply"
              options={{
                headerShown: true,
                title: t('driverApply.title'),
                headerBackTitle: t('route.back'),
              }}
            >
              {() => <DriverApplyContainer becomeDriver={core.becomeDriver} />}
            </Stack.Screen>
            <Stack.Screen
              name="Receipt"
              options={{
                headerShown: true,
                title: t('receipt.title'),
                headerBackTitle: t('route.back'),
              }}
            >
              {({ route: { params } }) => (
                <ReceiptContainer
                  rideId={params.rideId}
                  loadReceipt={core.api.receipt}
                  rate={core.api.rate}
                  appConfig={core.stores.appConfig}
                />
              )}
            </Stack.Screen>
            <Stack.Screen
              name="RideHistory"
              options={({ route: { params } }) => ({
                headerShown: true,
                title: t(`rideHistory.title.${params.as}`),
                headerBackTitle: t('route.back'),
              })}
            >
              {({ route: { params }, navigation }) => (
                <RideHistoryContainer
                  as={params.as}
                  loadPage={core.api.rideHistory}
                  edges={['left', 'right', 'bottom']}
                  showTitle={false}
                  onOpen={rideId => navigation.navigate('Receipt', { rideId })}
                />
              )}
            </Stack.Screen>
            <Stack.Screen name="EnrollPin">
              {({ navigation }) => (
                <AppPinContainer
                  core={core}
                  mode="enroll"
                  onCancel={navigation.goBack}
                  onSuccess={navigation.goBack}
                />
              )}
            </Stack.Screen>
            <Stack.Screen name="DisablePin">
              {({ navigation }) => (
                <AppPinContainer
                  core={core}
                  mode="disable"
                  onCancel={navigation.goBack}
                  onSuccess={navigation.goBack}
                />
              )}
            </Stack.Screen>
            <Stack.Screen
              name="ConfirmPin"
              listeners={{
                blur: () => {
                  pendingAction.current = undefined;
                  core.interruptPinCheck();
                },
              }}
            >
              {({ navigation }) => (
                <AppPinContainer
                  core={core}
                  mode="confirm"
                  onCancel={navigation.goBack}
                  onSuccess={() => {
                    const action = pendingAction.current;
                    pendingAction.current = undefined;
                    navigation.goBack();
                    action?.();
                  }}
                />
              )}
            </Stack.Screen>
            <Stack.Screen
              name="NotificationStatus"
              options={({ route: { params } }) => ({
                headerShown: true,
                title: t(`notification.${params.type}`),
                headerBackTitle: t('route.back'),
              })}
            >
              {({ route: { params } }) => (
                <RouteMessageScreen
                  edges={['left', 'right', 'bottom']}
                  title={t(
                    params.type === 'offer'
                      ? 'notification.offer.pending'
                      : `notification.ride.${params.status}`,
                  )}
                />
              )}
            </Stack.Screen>
          </Stack.Group>
        )}
        {(route === 'loading' ||
          route === 'maintenance' ||
          route === 'update') && (
          <Stack.Group>
            <Stack.Screen name={route}>
              {() => (
                <RouteMessageContainer route={route} storeUrl={storeUrl} />
              )}
            </Stack.Screen>
          </Stack.Group>
        )}
        {showDebug && (
          <Stack.Screen
            name="Debug"
            navigationKey={`${route}:${session.me?.id}`}
            options={{
              headerShown: true,
              title: t('route.debug'),
              headerBackTitle: t('route.back'),
            }}
          >
            {() => debug}
          </Stack.Screen>
        )}
      </Stack.Navigator>
    </NavigationContainer>
  );
}

const screenOptions = { headerShown: false };

const routeLayout = ({ children }: { children: ReactNode }) => (
  <PrivacyFrame>{children}</PrivacyFrame>
);
