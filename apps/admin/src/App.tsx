import type { RouteObject } from 'react-router';
import { LoginPage } from './auth/LoginPage';
import { MfaCallbackPage } from './auth/MfaCallbackPage';
import { RequirePermission, RequireSession } from './auth/session';
import { HomePage } from './home/HomePage';
import { AppLayout } from './layout/AppLayout';
import { NotFoundPage } from './layout/NotFoundPage';
import { StaffDetailPage } from './staff/StaffDetailPage';
import { StaffListPage } from './staff/StaffListPage';

export const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  { path: '/mfa/callback', element: <MfaCallbackPage /> },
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
        { path: '*', element: <NotFoundPage /> },
      ],
    }],
  },
];
