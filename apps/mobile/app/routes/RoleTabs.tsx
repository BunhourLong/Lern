import type { RideHistoryQuery } from '@lern/contracts';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { createNativeBottomTabNavigator } from '@react-navigation/bottom-tabs/unstable';
import { useIsFocused } from '@react-navigation/native';
import { isLiquidGlassAvailable } from 'expo-glass-effect';
import type { ReactNode } from 'react';
import type { ImageSourcePropType } from 'react-native';
import type { Edge } from 'react-native-safe-area-context';
import { useInteraction } from '../hooks/use-interaction';
import { useT } from '../i18n';
import DriverStatusContainer from '../screens/DriverStatus/DriverStatusContainer';
import type { DriverStatusActions } from '../screens/DriverStatus/DriverStatusContainer';
import EarningsContainer from '../screens/Earnings/EarningsContainer';
import RiderBookingContainer, {
  type RiderBookingActions,
} from '../screens/RiderBooking/RiderBookingContainer';
import RideHistoryContainer from '../screens/RideHistory/RideHistoryContainer';
import SettingsContainer from '../screens/Settings/SettingsContainer';
import type { SettingsActions } from '../screens/Settings/SettingsContainer';
import type { Api } from '../services/api.service';
import { TabBar } from './TabBar';

type Role = 'rider' | 'driver';
type TabName = 'home' | 'activity' | 'earnings' | 'account';
type TabParams = Record<TabName, undefined>;

const tabsByRole: Record<Role, readonly TabName[]> = {
  rider: ['home', 'activity', 'account'],
  driver: ['home', 'earnings', 'account'],
};
const icons: Record<TabName, ImageSourcePropType> = {
  home: require('../assets/icons/home.png'),
  activity: require('../assets/icons/activity.png'),
  earnings: require('../assets/icons/earnings.png'),
  account: require('../assets/icons/account.png'),
};
const screenOptions = { headerShown: false };
const screenEdges: Edge[] = ['top', 'left', 'right'];
const renderTabBar = (props: BottomTabBarProps) => (
  <TabBar {...props} icons={icons} />
);

// Tab-level focus: hooks can't run in a Screen's children function.
function TabScene({ render }: { render: (focused: boolean) => ReactNode }) {
  return render(useIsFocused());
}

const tabs = isLiquidGlassAvailable()
  ? { kind: 'native' as const, ...createNativeBottomTabNavigator<TabParams>() }
  : { kind: 'custom' as const, ...createBottomTabNavigator<TabParams>() };

export function RoleTabs({
  role,
  loadRideHistory,
  loadEarnings,
  showRiderHistory,
  onOpenHistory,
  driverStatus,
  riderBooking,
  onOpenRideMap,
  settings,
  onApply,
  onOpenReceipt,
  onDebug,
}: {
  role: Role;
  loadRideHistory: Api['rideHistory'];
  loadEarnings: Api['earnings'];
  showRiderHistory: boolean;
  onOpenHistory: (as: RideHistoryQuery['as']) => void;
  driverStatus: DriverStatusActions;
  riderBooking: Omit<RiderBookingActions, 'onOpenMap'>;
  onOpenRideMap?: () => void;
  settings: SettingsActions;
  onApply: () => void;
  onOpenReceipt: (rideId: string) => void;
  onDebug?: () => void;
}) {
  const t = useT();
  const focused = useIsFocused();
  const names = tabsByRole[role];
  const interact = useInteraction();
  const listeners = { tabPress: interact };
  const renderTab = (name: TabName, tabFocused: boolean) => {
    if (name === 'account')
      return (
        <SettingsContainer
          {...settings}
          edges={screenEdges}
          onApply={role === 'rider' ? onApply : undefined}
        />
      );
    if (name === 'home')
      return role === 'driver' ? (
        <DriverStatusContainer
          {...driverStatus}
          onDebug={onDebug}
          edges={screenEdges}
        />
      ) : (
        <RiderBookingContainer
          {...riderBooking}
          onOpenMap={onOpenRideMap}
          focused={focused}
          onDebug={onDebug}
          edges={screenEdges}
        />
      );
    if (name === 'activity')
      return (
        <RideHistoryContainer
          as="rider"
          loadPage={loadRideHistory}
          edges={screenEdges}
          onOpen={onOpenReceipt}
          focused={tabFocused}
        />
      );
    return (
      <EarningsContainer
        loadEarnings={loadEarnings}
        showRiderHistory={showRiderHistory}
        onOpenHistory={onOpenHistory}
        edges={screenEdges}
        focused={tabFocused}
      />
    );
  };

  if (tabs.kind === 'native') {
    const { Navigator, Screen } = tabs;
    return (
      <Navigator screenListeners={listeners} screenOptions={screenOptions}>
        {names.map(name => (
          <Screen
            key={name}
            name={name}
            options={{
              title: t(`tab.${name}`),
              tabBarIcon: { type: 'image', source: icons[name] },
            }}
          >
            {() => <TabScene render={on => renderTab(name, on)} />}
          </Screen>
        ))}
      </Navigator>
    );
  }

  const { Navigator, Screen } = tabs;
  return (
    <Navigator
      screenListeners={{
        tabPress: e => {
          if (!interact()) e.preventDefault();
        },
      }}
      screenOptions={screenOptions}
      tabBar={renderTabBar}
    >
      {names.map(name => (
        <Screen key={name} name={name} options={{ title: t(`tab.${name}`) }}>
          {() => <TabScene render={on => renderTab(name, on)} />}
        </Screen>
      ))}
    </Navigator>
  );
}
