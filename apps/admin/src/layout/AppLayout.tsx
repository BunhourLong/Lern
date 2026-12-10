import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { logout } from '../auth/api';
import { hasPermission, useSession } from '../auth/session';
import { strings } from '../strings/strings';
import { navEntries } from './nav';

export function AppLayout() {
  const { pathname } = useLocation();
  const client = useQueryClient();
  const navigate = useNavigate();
  const { data } = useSession();
  const links = navEntries.filter(({ permission }) => !permission || hasPermission(data?.staff.permissions, permission));
  const signOut = useMutation({
    mutationFn: () => logout(client),
    networkMode: 'always',
    onSuccess: () => {
      client.clear();
      void navigate('/login', { replace: true });
    },
  });
  const main = useRef<HTMLElement>(null);
  const shown = useRef(pathname);
  // A client-side page change announces nothing by itself: move focus to the new content, never on first load
  useEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    (main.current?.querySelector<HTMLHeadingElement>('h1[tabindex="-1"]') ?? main.current)?.focus();
  }, [pathname]);

  return (
    <div className="shell">
      {/* First tab stop; main takes focus because of tabIndex -1 */}
      <a className="skip-link" href="#main">
        {strings.layout.skipToContent}
      </a>
      <header className="shell-header">
        <span className="shell-brand">{strings.app.name}</span>
        <button className="auth-button" type="button" disabled={signOut.isPending} onClick={() => signOut.mutate()}>
          {strings.auth.logout.action}
        </button>
        {signOut.isError && <p className="shell-header-error" role="alert">{strings.auth.logout.failed}</p>}
      </header>
      <nav className="shell-nav" aria-label={strings.nav.label}>
        <ul>
          {links.map(({ to, label }) => (
            <li key={to}>
              <NavLink to={to} end={to === '/'}>
                {label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" ref={main} className="shell-main" tabIndex={-1}>
        <Outlet />
      </main>
    </div>
  );
}
