import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test } from 'vitest';
import { routes } from './App';
import { strings } from './strings/strings';

afterEach(cleanup);

const renderAt = (path: string) =>
  render(<RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />);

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
