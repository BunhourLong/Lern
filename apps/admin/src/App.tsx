import type { RouteObject } from 'react-router';
import { LoginPage } from './auth/LoginPage';
import { MfaCallbackPage } from './auth/MfaCallbackPage';
import { RequireSession } from './auth/session';
import { HomePage } from './home/HomePage';
import { AppLayout } from './layout/AppLayout';
import { NotFoundPage } from './layout/NotFoundPage';

export const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  { path: '/mfa/callback', element: <MfaCallbackPage /> },
  {
    element: <RequireSession />,
    children: [{
      element: <AppLayout />,
      children: [
        { index: true, element: <HomePage /> },
        { path: '*', element: <NotFoundPage /> },
      ],
    }],
  },
];
