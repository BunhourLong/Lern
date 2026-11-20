import type { RideHistoryQuery } from '@lern/contracts';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { NotificationTarget } from '../boot/core';
import type { RootRoute } from './root-route';

export type RootStackParams = Record<
  | RootRoute
  | 'Debug'
  | 'AppLock'
  | 'EnrollPin'
  | 'DisablePin'
  | 'ConfirmPin'
  | 'DriverApply'
  | 'RiderRideMap',
  undefined
> & {
  Otp: { phone: string; sentAt: number };
  NotificationStatus: NotificationTarget;
  Receipt: { rideId: string };
  RideHistory: { as: RideHistoryQuery['as'] };
};

export const Stack = createNativeStackNavigator<RootStackParams>();
