import type { AdminPermission } from '@lern/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, Outlet } from 'react-router';
import { ForbiddenPage } from '../layout/ForbiddenPage';
import { strings } from '../strings/strings';
import { ApiError, getSession, InvalidResponseError, meKey } from './api';

export function useSession() {
  const client = useQueryClient();
  return useQuery({
    queryKey: meKey,
    queryFn: () => getSession(client),
    refetchOnMount: false,
    retry: (count, error) => count < 3 &&
      !(error instanceof ApiError && error.status >= 400 && error.status < 500) &&
      !(error instanceof InvalidResponseError),
  });
}

export function SessionFeedback({ session }: { session: ReturnType<typeof useSession> }) {
  const { checking, checkFailed, retry } = strings.auth;
  return (
    <main className="auth-main">
      <title>{strings.app.title(session.isError ? checkFailed : checking)}</title>
      {session.isError ? (
        <>
          <p role="alert">{checkFailed}</p>
          <button className="auth-button" type="button" onClick={() => void session.refetch()}>{retry}</button>
        </>
      ) : <p role="status">{checking}</p>}
    </main>
  );
}

export function RequireSession() {
  const session = useSession();
  if (session.data === undefined) return <SessionFeedback session={session} />;
  // When /me answers as another staff member, a mounted page keeps the previous person's rows on screen (queries are dropped).
  return session.data ? <Outlet key={session.data.staff.id} /> : <Navigate to="/login" replace />;
}

export type PermissionRequirement = AdminPermission | readonly AdminPermission[] | { all: readonly AdminPermission[] };

export function hasPermission(granted: readonly AdminPermission[] | undefined, required: PermissionRequirement) {
  if (typeof required === 'string') return granted?.includes(required) ?? false;
  if ('all' in required) return required.all.every((permission) => granted?.includes(permission));
  return required.some((permission) => granted?.includes(permission));
}

export function RequirePermission({ permission }: { permission: PermissionRequirement }) {
  const { data } = useSession();
  return hasPermission(data?.staff.permissions, permission) ? <Outlet /> : <ForbiddenPage />;
}
