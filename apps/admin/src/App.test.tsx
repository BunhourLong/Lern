import type { AdminPermission } from '@lern/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { routes } from './App';
import { meKey } from './auth/api';
import { RequirePermission, RequireSession } from './auth/session';
import { HomePage } from './home/HomePage';
import { AppLayout } from './layout/AppLayout';
import { strings } from './strings/strings';

afterEach(cleanup);

const probe = vi.hoisted(() => ({ to: '/permission-probe', label: 'Permission probe', permission: 'users.view' as const }));
const { permission } = probe;

vi.mock('./layout/nav', async (importOriginal) => {
  const { navEntries } = await importOriginal<typeof import('./layout/nav')>();
  return { navEntries: [...navEntries, probe] };
});

function renderAt(path: string, permissions: AdminPermission[] = [], routeTable = routes) {
  const client = new QueryClient();
  client.setQueryData(meKey, {
    staff: { id: '123e4567-e89b-42d3-a456-426614174000', email: 'staff@lern.example', displayName: 'Staff', isSuperAdmin: false, permissions },
    csrfToken: 'staff-csrf-token',
  });

  const router = createMemoryRouter(routeTable, { initialEntries: [path] });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

test('the shell has banner, navigation and main landmarks around the home page', () => {
  renderAt('/');

  expect(screen.getByRole('banner')).toHaveProperty('textContent', expect.stringContaining(strings.app.name));
  expect(screen.getByRole('navigation', { name: strings.nav.label })).toBeDefined();
  const main = screen.getByRole('main');
  expect(main.querySelector('h1')?.textContent).toBe(strings.home.title);
});

test('the first tab stop is a skip link to a focusable main', () => {
  renderAt('/');

  const firstFocusable = document.body.querySelector(
    ':is(a[href], button, input, select, textarea, [tabindex]):not([tabindex="-1"])',
  );
  expect(firstFocusable).toBe(screen.getByRole('link', { name: strings.layout.skipToContent }));
  expect(firstFocusable?.getAttribute('href')).toBe('#main');
  const main = screen.getByRole('main');
  expect(main.id).toBe('main');
  // jsdom reports tabIndex -1 for any main, so read the attribute that makes it focusable
  expect(main.getAttribute('tabindex')).toBe('-1');
});

test('an unknown path shows the not-found page inside the shell', () => {
  renderAt('/no-such-page');

  expect(screen.getByRole('main').querySelector('h1')?.textContent).toBe(strings.notFound.title);
  expect(screen.getByRole('link', { name: strings.notFound.home }).getAttribute('href')).toBe('/');
  expect(screen.getByRole('banner')).toBeDefined();
});

test('each page names itself in the document title', () => {
  renderAt('/');
  expect(document.title).toBe(strings.app.title(strings.home.title));
  cleanup();

  renderAt('/no-such-page');
  expect(document.title).toBe(strings.app.title(strings.notFound.title));
});

test('a first load leaves focus alone; moving to another page focuses main', () => {
  renderAt('/no-such-page');
  expect(document.activeElement).toBe(document.body);

  fireEvent.click(screen.getByRole('link', { name: strings.notFound.home }));

  const main = screen.getByRole('main');
  expect(main.querySelector('h1')?.textContent).toBe(strings.home.title);
  expect(document.activeElement).toBe(main);
});

test('navigation shows only held permissions and marks the active link', () => {
  renderAt('/');
  const links = () => within(screen.getByRole('navigation', { name: strings.nav.label }));
  expect(links().queryByRole('link', { name: probe.label })).toBeNull();
  expect(links().getByRole('link', { name: strings.nav.home }).getAttribute('aria-current')).toBe('page');
  cleanup();

  renderAt(probe.to, [permission]);
  expect(links().queryByRole('link', { name: probe.label })?.getAttribute('aria-current')).toBe('page');
  expect(links().getByRole('link', { name: strings.nav.home }).hasAttribute('aria-current')).toBe(false);
});

test.each([
  { title: 'denies the test route without permission', allowed: false, path: probe.to },
  { title: 'allows the test route with permission', allowed: true, path: probe.to },
  { title: 'keeps the parent nav link active on a test sub-route', allowed: true, path: `${probe.to}/123` },
])('$title', ({ allowed, path }) => {
  const loadRouteData = vi.fn();
  function ProbePage() {
    loadRouteData();
    return <h1>{probe.label}</h1>;
  }

  const routeTable: RouteObject[] = [{
    element: <RequireSession />,
    children: [{
      element: <AppLayout />,
      children: [
        { index: true, element: <HomePage /> },
        {
          element: <RequirePermission permission={permission} />,
          children: [
            { path: probe.to, element: <ProbePage /> },
            { path: `${probe.to}/:id`, element: <ProbePage /> },
          ],
        },
      ],
    }],
  }];
  const router = renderAt(path, allowed ? [permission] : [], routeTable);

  const main = screen.getByRole('main');
  const heading = within(main).getByRole('heading');
  expect(router.state.location.pathname).toBe(path);
  expect(heading.textContent).toBe(allowed ? probe.label : strings.forbidden.title);
  expect(loadRouteData).toHaveBeenCalledTimes(allowed ? 1 : 0);
  if (allowed) {
    const nav = screen.getByRole('navigation', { name: strings.nav.label });
    expect(within(nav).getByRole('link', { name: probe.label }).getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByRole('link', { name: strings.nav.home }).hasAttribute('aria-current')).toBe(false);
  } else {
    expect(document.title).toBe(strings.app.title(strings.forbidden.title));
    expect(screen.getByRole('navigation', { name: strings.nav.label })).toBeDefined();
    expect(document.activeElement).toBe(document.body);

    fireEvent.click(within(main).getByRole('link', { name: strings.forbidden.home }));

    expect(within(main).getByRole('heading').textContent).toBe(strings.home.title);
    expect(document.activeElement).toBe(main);
  }
});
