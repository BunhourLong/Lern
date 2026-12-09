import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { logout } from '../auth/api';
import { strings } from '../strings/strings';

export function AppLayout() {
  const { pathname } = useLocation();
  const client = useQueryClient();
  const navigate = useNavigate();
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
    main.current?.focus();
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
          <li>
            <NavLink to="/" end>
              {strings.nav.home}
            </NavLink>
          </li>
        </ul>
      </nav>
      <main id="main" ref={main} className="shell-main" tabIndex={-1}>
        <Outlet />
      </main>
    </div>
  );
}
