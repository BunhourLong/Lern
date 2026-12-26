import { DataSource, type DataSourceOptions } from 'typeorm';
import { EnablePostgis1792383670000 } from './migrations/1792383670000-enable-postgis';
import { CreateUsersAndRefreshTokens1792391315000 } from './migrations/1792391315000-create-users-and-refresh-tokens';
import { CreateUserRoles1792391999000 } from './migrations/1792391999000-create-user-roles';
import { CreateDrivers1792392447000 } from './migrations/1792392447000-create-drivers';
import { CreateQuotes1792483200000 } from './migrations/1792483200000-create-quotes';
import { CreateRides1792486800000 } from './migrations/1792486800000-create-rides';
import { CreateIdempotencyKeys1792486900000 } from './migrations/1792486900000-create-idempotency-keys';
import { RidesOneActivePerDriver1792573200000 } from './migrations/1792573200000-rides-one-active-per-driver';
import { CreateRideEvents1792576800000 } from './migrations/1792576800000-create-ride-events';
import { RidesCancelReason1792583685644 } from './migrations/1792583685644-rides-cancel-reason';
import { CreateDriverLocations1792591652004 } from './migrations/1792591652004-create-driver-locations';
import { CreateTripPoints1792593369866 } from './migrations/1792593369866-create-trip-points';
import { CreateOutboxEvents1792629104815 } from './migrations/1792629104815-create-outbox-events';
import { DriversAvailability1793241466000 } from './migrations/1793241466000-drivers-availability';
import { CreateRideOffers1793241933000 } from './migrations/1793241933000-create-ride-offers';
import { CreateDriverAvailabilityEvents1793255695994 } from './migrations/1793255695994-create-driver-availability-events';
import { RideOffersEta1793433600000 } from './migrations/1793433600000-ride-offers-eta';
import { DriverLocationsStaleRide1793520000000 } from './migrations/1793520000000-driver-locations-stale-ride';
import { CreateRideFlags1793606400000 } from './migrations/1793606400000-create-ride-flags';
import { CreateDeviceTokens1793692800000 } from './migrations/1793692800000-create-device-tokens';
import { DeviceTokensLocale1794816000000 } from './migrations/1794816000000-device-tokens-locale';
import { CreateRateCards1794902400000 } from './migrations/1794902400000-create-rate-cards';
import { QuotesDuration1794988800000 } from './migrations/1794988800000-quotes-duration';
import { RidesCreatedAtIndex1795075200000 } from './migrations/1795075200000-rides-created-at-index';
import { QuotesSurge1795161600000 } from './migrations/1795161600000-quotes-surge';
import { RidesCommission1795248000000 } from './migrations/1795248000000-rides-commission';
import { CreateDriverLedgerEntries1795334400000 } from './migrations/1795334400000-create-driver-ledger-entries';
import { DriverLedgerDriverIndex1795420800000 } from './migrations/1795420800000-driver-ledger-driver-index';
import { CreateRatings1795507200000 } from './migrations/1795507200000-create-ratings';
import { RidesHistoryIndexes1795593600000 } from './migrations/1795593600000-rides-history-indexes';
import { StaffAuthAndDropAdminRole1795680000000 } from './migrations/1795680000000-staff-auth-and-drop-admin-role';
import { AdminRbacAndAuditLog1795766400000 } from './migrations/1795766400000-admin-rbac-and-audit-log';
import { CreateDriverVerifications1795852800000 } from './migrations/1795852800000-create-driver-verifications';
import { StaffRideEvents1797073200000 } from './migrations/1797073200000-staff-ride-events';
import { CreateVerificationMedia1797159600000 } from './migrations/1797159600000-create-verification-media';
import { MediaPurgeReasons1797246000000 } from './migrations/1797246000000-media-purge-reasons';
import { VerificationRefusalReason1797332400000 } from './migrations/1797332400000-verification-refusal-reason';
import { CreateUserNotes1797418800000 } from './migrations/1797418800000-create-user-notes';
import { RideFlagResolutions1797505200000 } from './migrations/1797505200000-ride-flag-resolutions';
import { CreateRideDisputes1797591600000 } from './migrations/1797591600000-create-ride-disputes';
import { DeviceTokensSession1797678000000 } from './migrations/1797678000000-device-tokens-session';

// Migrations are listed, not globbed, so the same list works from ts (tests) and dist (CLI)
export const migrations = [
  EnablePostgis1792383670000,
  CreateUsersAndRefreshTokens1792391315000,
  CreateUserRoles1792391999000,
  CreateDrivers1792392447000,
  CreateQuotes1792483200000,
  CreateRides1792486800000,
  CreateIdempotencyKeys1792486900000,
  RidesOneActivePerDriver1792573200000,
  CreateRideEvents1792576800000,
  RidesCancelReason1792583685644,
  CreateDriverLocations1792591652004,
  CreateTripPoints1792593369866,
  CreateOutboxEvents1792629104815,
  DriversAvailability1793241466000,
  CreateRideOffers1793241933000,
  CreateDriverAvailabilityEvents1793255695994,
  RideOffersEta1793433600000,
  DriverLocationsStaleRide1793520000000,
  CreateRideFlags1793606400000,
  CreateDeviceTokens1793692800000,
  DeviceTokensLocale1794816000000,
  CreateRateCards1794902400000,
  QuotesDuration1794988800000,
  RidesCreatedAtIndex1795075200000,
  QuotesSurge1795161600000,
  RidesCommission1795248000000,
  CreateDriverLedgerEntries1795334400000,
  DriverLedgerDriverIndex1795420800000,
  CreateRatings1795507200000,
  RidesHistoryIndexes1795593600000,
  StaffAuthAndDropAdminRole1795680000000,
  AdminRbacAndAuditLog1795766400000,
  CreateDriverVerifications1795852800000,
  StaffRideEvents1797073200000,
  CreateVerificationMedia1797159600000,
  MediaPurgeReasons1797246000000,
  VerificationRefusalReason1797332400000,
  CreateUserNotes1797418800000,
  RideFlagResolutions1797505200000,
  CreateRideDisputes1797591600000,
  DeviceTokensSession1797678000000,
];

export function dataSourceOptions(url: string): DataSourceOptions {
  return { type: 'postgres', url, synchronize: false, migrations };
}

export function createDataSource(url: string): DataSource {
  return new DataSource(dataSourceOptions(url));
}
