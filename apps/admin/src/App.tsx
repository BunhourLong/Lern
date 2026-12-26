import type { RouteObject } from 'react-router';
import { OpenByIdPage } from './accounts/OpenByIdPage';
import { AuditLogPage } from './audit/AuditLogPage';
import { LoginPage } from './auth/LoginPage';
import { MfaCallbackPage } from './auth/MfaCallbackPage';
import { RequirePermission, RequireSession } from './auth/session';
import { DriverVerificationPage } from './driver-verifications/DriverVerificationPage';
import { DriverVerificationsPage } from './driver-verifications/DriverVerificationsPage';
import { DriverPage } from './drivers/DriverPage';
import { HomePage } from './home/HomePage';
import { AcceptInvitePage } from './invites/AcceptInvitePage';
import { InvitesPage } from './invites/InvitesPage';
import { AppLayout } from './layout/AppLayout';
import { NotFoundPage } from './layout/NotFoundPage';
import { casePermissions } from './ride-cases/api';
import { RideDisputePage } from './ride-disputes/RideDisputePage';
import { RideDisputesPage } from './ride-disputes/RideDisputesPage';
import { RideFlagPage } from './ride-flags/RideFlagPage';
import { RideFlagsPage } from './ride-flags/RideFlagsPage';
import { RidePage } from './rides/RidePage';
import { rolesReadPermissions } from './roles/api';
import { RoleDetailPage } from './roles/RoleDetailPage';
import { RolesListPage } from './roles/RolesListPage';
import { StaffDetailPage } from './staff/StaffDetailPage';
import { StaffListPage } from './staff/StaffListPage';
import { strings } from './strings/strings';
import { UserPage } from './users/UserPage';
import { UsersPage } from './users/UsersPage';

export const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  { path: '/mfa/callback', element: <MfaCallbackPage /> },
  { path: '/invite', element: <AcceptInvitePage /> },
  {
    element: <RequireSession />,
    children: [{
      element: <AppLayout />,
      children: [
        { index: true, element: <HomePage /> },
        {
          element: <RequirePermission permission="staff.view" />,
          children: [
            { path: '/staff', element: <StaffListPage /> },
            { path: '/staff/:id', element: <StaffDetailPage /> },
          ],
        },
        {
          element: <RequirePermission permission={['staff.invite', 'staff.view']} />,
          children: [{ path: '/invites', element: <InvitesPage /> }],
        },
        {
          element: <RequirePermission permission={rolesReadPermissions} />,
          children: [
            { path: '/roles', element: <RolesListPage /> },
            { path: '/roles/:id', element: <RoleDetailPage /> },
          ],
        },
        {
          element: <RequirePermission permission="audit.view" />,
          children: [{ path: '/audit', element: <AuditLogPage /> }],
        },
        {
          element: <RequirePermission permission="drivers.verify" />,
          children: [
            { path: '/driver-verifications', element: <DriverVerificationsPage /> },
            { path: '/driver-verifications/:id', element: <DriverVerificationPage /> },
          ],
        },
        {
          element: <RequirePermission permission="drivers.view" />,
          children: [
            { path: '/drivers', element: <OpenByIdPage key="drivers" area="drivers" label={strings.drivers.driverId} /> },
            { path: '/drivers/:userId', element: <DriverPage /> },
          ],
        },
        {
          element: <RequirePermission permission="users.view" />,
          children: [
            { path: '/users', element: <UsersPage /> },
            { path: '/users/:userId', element: <UserPage /> },
          ],
        },
        {
          element: <RequirePermission permission="rides.view" />,
          children: [
            { path: '/rides', element: <OpenByIdPage key="rides" area="rides" label={strings.drivers.rideId} /> },
            { path: '/rides/:rideId', element: <RidePage /> },
          ],
        },
        {
          element: <RequirePermission permission={casePermissions['ride-flags']} />,
          children: [
            { path: '/ride-flags', element: <RideFlagsPage /> },
            { path: '/ride-flags/:flagId', element: <RideFlagPage /> },
          ],
        },
        {
          element: <RequirePermission permission={casePermissions['ride-disputes']} />,
          children: [
            { path: '/ride-disputes', element: <RideDisputesPage /> },
            { path: '/ride-disputes/:disputeId', element: <RideDisputePage /> },
          ],
        },
        { path: '*', element: <NotFoundPage /> },
      ],
    }],
  },
];
