import type { RideHistoryItem, RideHistoryPage } from '@lern/contracts';
import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import { RefreshControl, StyleSheet, useColorScheme } from 'react-native';
import { spacing, touch } from '@theme';
import { InteractionContext } from '../../hooks/use-interaction';
import { LanguageContext } from '../../i18n';
import { ApiError } from '../../services/api.service';
import RideHistoryContainer from './RideHistoryContainer';

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

jest.mock('react-native/Libraries/Utilities/useColorScheme', () => ({
  default: jest.fn(() => 'light'),
}));

const completed: RideHistoryItem = {
  id: '00000000-0000-4000-8000-000000000001',
  status: 'completed',
  version: 3,
  vehicleType: 'remork',
  pickup: { lat: 11.55, lng: 104.92 },
  dropoff: { lat: 11.54, lng: 104.92 },
  fare: { amountMinor: 12_000, currency: 'KHR' },
  createdAt: '2026-11-20T17:00:00.000Z',
};
const cancelled: RideHistoryItem = {
  ...completed,
  id: '00000000-0000-4000-8000-000000000002',
  status: 'cancelled',
  vehicleType: 'moto',
  createdAt: '2026-11-20T16:59:59.999Z',
};
const unmatched: RideHistoryItem = {
  ...cancelled,
  id: '00000000-0000-4000-8000-000000000003',
  status: 'no_driver_found',
  vehicleType: 'bajaj',
};
const first = { items: [completed], nextCursor: 'page-2' };
const last = { items: [cancelled, unmatched], nextCursor: null };
const empty = { items: [], nextCursor: null };
const list = () => screen.getByTestId('ride-history-list');
// Screen's wrapper View: the first host View above the list.
const screenWrapper = () => {
  let node = list().parent;
  while (node && node.type !== 'View') node = node.parent;
  return node;
};
const retry = () => screen.getByRole('button', { name: 'Try again' });
const rowText = (text: string) =>
  screen.queryByText(text, { includeHiddenElements: true });

beforeEach(() => jest.mocked(useColorScheme).mockReturnValue('light'));

function deferredPage() {
  let resolve!: (page: RideHistoryPage) => void;
  const promise = new Promise<RideHistoryPage>(done => (resolve = done));
  return { promise, resolve };
}

function reachListEnd() {
  return act(() => {
    list().props.onEndReached?.({ distanceFromEnd: 0 });
  });
}

function pullToRefresh() {
  const control = list().props.refreshControl;
  expect(control.type).toBe(RefreshControl);
  return act(() => {
    control.props.onRefresh();
  });
}

test('shows first-page loading and then finished rides in API order', async () => {
  const page = deferredPage();
  const loadPage = jest.fn(() => page.promise);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);

  expect(loadPage).toHaveBeenCalledWith('rider');
  expect(screen.getByText('Loading rides…')).toBeOnTheScreen();
  await act(() =>
    page.resolve({
      items: [completed, cancelled, unmatched],
      nextCursor: null,
    }),
  );

  expect(rowText('21 November 2026, 00:00')).toBeOnTheScreen();
  expect(rowText('No driver found')).toBeOnTheScreen();
  expect(
    screen.getAllByLabelText(/៛$/).map(row => row.props.accessibilityLabel),
  ).toEqual([
    '21 November 2026, 00:00, Completed, Remork, 12,000 ៛',
    '20 November 2026, 23:59, Cancelled, Motorbike, 12,000 ៛',
    '20 November 2026, 23:59, No driver found, Bajaj, 12,000 ៛',
  ]);
});

test('opens a completed ride from its single accessible row button', async () => {
  const onOpen = jest.fn();
  await render(
    <RideHistoryContainer
      as="rider"
      loadPage={async () => first}
      onOpen={onOpen}
    />,
  );

  const label = '21 November 2026, 00:00, Completed, Remork, 12,000 ៛';
  const rows = screen.getAllByLabelText(label);
  expect(rows).toHaveLength(1);
  const row = screen.getByRole('button', { name: label });
  expect(row).toHaveProp('accessibilityHint', 'Opens the receipt');
  await fireEvent.press(row);
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(completed.id);
});

test('draws a screen-reader-hidden chevron only on the completed ride button', async () => {
  await render(
    <RideHistoryContainer
      as="rider"
      loadPage={async () => ({
        items: [completed, cancelled, unmatched],
        nextCursor: null,
      })}
      onOpen={jest.fn()}
    />,
  );

  expect(screen.queryByText('›')).toBeNull();
  expect(
    screen.getAllByText('›', { includeHiddenElements: true }),
  ).toHaveLength(1);
  const row = screen.getByRole('button', { name: /Completed, Remork/ });
  expect(
    within(row).getByText('›', { includeHiddenElements: true }),
  ).toBeOnTheScreen();
});

test('gives the completed ride button the minimum touch height', async () => {
  await render(
    <RideHistoryContainer
      as="rider"
      loadPage={async () => first}
      onOpen={jest.fn()}
    />,
  );

  expect(screen.getByRole('button', { name: /Completed, Remork/ })).toHaveStyle({
    minHeight: touch.min,
  });
});

test('ignores a completed ride press when interaction is blocked', async () => {
  const onOpen = jest.fn();
  await render(
    <InteractionContext.Provider value={() => false}>
      <RideHistoryContainer
        as="rider"
        loadPage={async () => first}
        onOpen={onOpen}
      />
    </InteractionContext.Provider>,
  );

  await fireEvent.press(screen.getByRole('button', { name: /Completed, Remork/ }));
  expect(onOpen).not.toHaveBeenCalled();
});

test.each([
  '20 November 2026, 23:59, Cancelled, Motorbike, 12,000 ៛',
  '20 November 2026, 23:59, No driver found, Bajaj, 12,000 ៛',
])('keeps the row for %s non-pressable', async label => {
  const onOpen = jest.fn();
  await render(
    <RideHistoryContainer
      as="rider"
      loadPage={async () => last}
      onOpen={onOpen}
    />,
  );

  const row = screen.getByLabelText(label);
  expect(row).toHaveProp('accessible', true);
  expect(row.props.onPress).toBeUndefined();
  expect(screen.queryByRole('button', { name: label })).toBeNull();
  await fireEvent.press(row);
  expect(onOpen).not.toHaveBeenCalled();
});

test('renders Khmer history in dark mode and can load the driver side', async () => {
  jest.mocked(useColorScheme).mockReturnValue('dark');
  const loadPage = jest.fn(async () => first);
  await render(
    <LanguageContext.Provider value="km">
      <RideHistoryContainer as="driver" loadPage={loadPage} />
    </LanguageContext.Provider>,
  );

  expect(loadPage).toHaveBeenCalledWith('driver');
  expect(rowText('21 វិច្ឆិកា 2026, 00:00')).toBeOnTheScreen();
  expect(rowText('រ៉ឺម៉ក')).toBeOnTheScreen();
});

test('loads the next cursor at the end and appends older rows', async () => {
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(last);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
  await reachListEnd();

  expect(loadPage.mock.calls).toEqual([['rider'], ['rider', 'page-2']]);
  expect(rowText('Completed')).toBeOnTheScreen();
  expect(rowText('Cancelled')).toBeOnTheScreen();
});

test('does not request another page when nextCursor is null', async () => {
  const loadPage = jest.fn(async () => last);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
  await reachListEnd();

  expect(loadPage.mock.calls).toEqual([['rider']]);
});

test('ignores a second end-reached event while the same cursor is loading', async () => {
  const page = deferredPage();
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(page.promise);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
  await reachListEnd();
  await reachListEnd();

  expect(loadPage.mock.calls).toEqual([['rider'], ['rider', 'page-2']]);
  await act(() => page.resolve(last));
  expect(rowText('Cancelled')).toBeOnTheScreen();
});

test('pulling to refresh starts at page one and replaces the rows', async () => {
  const refreshed = deferredPage();
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(last)
    .mockReturnValueOnce(refreshed.promise);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
  await reachListEnd();
  await pullToRefresh();

  expect(list().props.refreshControl.props.refreshing).toBe(true);
  await act(() => refreshed.resolve({ items: [unmatched], nextCursor: null }));
  expect(loadPage.mock.calls).toEqual([
    ['rider'],
    ['rider', 'page-2'],
    ['rider'],
  ]);
  expect(list().props.refreshControl.props.refreshing).toBe(false);
  expect(rowText('Completed')).toBeNull();
  expect(rowText('Cancelled')).toBeNull();
  expect(rowText('No driver found')).toBeOnTheScreen();
});

test.each([
  [0, 'Offline'],
  [500, 'Could not load your rides.'],
])(
  'keeps rows and retries refresh without a cursor after status %i',
  async (status, message) => {
    const refreshed = deferredPage();
    const loadPage = jest
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...last, nextCursor: 'page-3' })
      .mockRejectedValueOnce(new ApiError(status, null))
      .mockReturnValueOnce(refreshed.promise);
    await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
    await reachListEnd();
    await pullToRefresh();

    expect(rowText('Completed')).toBeOnTheScreen();
    expect(rowText('Cancelled')).toBeOnTheScreen();
    expect(screen.getByText(message)).toBeOnTheScreen();
    expect(list().props.ListFooterComponent).toBeDefined();

    await reachListEnd();
    await fireEvent.press(retry());
    expect(loadPage.mock.calls).toEqual([
      ['rider'],
      ['rider', 'page-2'],
      ['rider'],
      ['rider'],
    ]);
    expect(retry()).toBeBusy();
    expect(retry()).toBeDisabled();
    await act(() => refreshed.resolve(empty));
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.getByText('No rides yet')).toBeOnTheScreen();
  },
);

test('keeps rows visible while refresh is pending', async () => {
  const refreshed = deferredPage();
  const loadPage = jest
    .fn(() => refreshed.promise)
    .mockResolvedValueOnce(first);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);

  await pullToRefresh();

  expect(rowText('Completed')).toBeOnTheScreen();
  await act(() => refreshed.resolve(empty));
});

test('hides the empty title while refreshing an empty list', async () => {
  const refreshed = deferredPage();
  const loadPage = jest
    .fn(() => refreshed.promise)
    .mockResolvedValueOnce(empty);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
  expect(screen.getByText('No rides yet')).toBeOnTheScreen();

  await pullToRefresh();

  expect(screen.queryByText('No rides yet')).toBeNull();
  await act(() => refreshed.resolve(empty));
  expect(screen.getByText('No rides yet')).toBeOnTheScreen();
});

test('ignores pull to refresh while the first page is loading', async () => {
  const page = deferredPage();
  const loadPage = jest.fn(() => page.promise);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);

  await pullToRefresh();

  expect(loadPage).toHaveBeenCalledTimes(1);
  await act(() => page.resolve(first));
});

test('ignores pull to refresh while another refresh is in flight', async () => {
  const page = deferredPage();
  const loadPage = jest.fn(() => page.promise).mockResolvedValueOnce(first);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);

  await pullToRefresh();
  expect(list().props.refreshControl.props.refreshing).toBe(true);
  await pullToRefresh();

  expect(loadPage).toHaveBeenCalledTimes(2);
  await act(() => page.resolve(first));
});

test('refreshes page one when its tab regains focus and keeps rows while it loads', async () => {
  const refreshed = deferredPage();
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(refreshed.promise);
  const view = (focused: boolean) => (
    <RideHistoryContainer as="rider" loadPage={loadPage} focused={focused} />
  );
  const { rerender } = await render(view(true));
  await rerender(view(true));
  await rerender(view(false));
  expect(loadPage).toHaveBeenCalledTimes(1);

  await rerender(view(true));

  expect(loadPage.mock.calls).toEqual([['rider'], ['rider']]);
  expect(list().props.refreshControl.props.refreshing).toBe(true);
  expect(rowText('Completed')).toBeOnTheScreen();
  await act(() => refreshed.resolve(last));
  expect(list().props.refreshControl.props.refreshing).toBe(false);
  expect(rowText('Completed')).toBeNull();
  expect(rowText('Cancelled')).toBeOnTheScreen();
});

test('a refocus while page one is loading sends no second request', async () => {
  const page = deferredPage();
  const loadPage = jest.fn(() => page.promise);
  const view = (focused: boolean) => (
    <RideHistoryContainer as="rider" loadPage={loadPage} focused={focused} />
  );
  const { rerender } = await render(view(true));
  await rerender(view(false));
  await rerender(view(true));

  expect(loadPage).toHaveBeenCalledTimes(1);
  await act(() => page.resolve(first));
  expect(rowText('Completed')).toBeOnTheScreen();
});

test.each([
  ['the first page failed', [new ApiError(0, null)]],
  ['a refresh of an empty list failed', [empty, new ApiError(0, null)]],
])(
  'a refocus after %s retries and keeps the error panel',
  async (_, outcomes) => {
    const page = deferredPage();
    const loadPage = jest.fn(() => page.promise);
    for (const outcome of outcomes)
      if (outcome instanceof Error) loadPage.mockRejectedValueOnce(outcome);
      else loadPage.mockResolvedValueOnce(outcome);
    const view = (focused: boolean) => (
      <RideHistoryContainer as="rider" loadPage={loadPage} focused={focused} />
    );
    const { rerender } = await render(view(true));
    if (outcomes.length > 1) await pullToRefresh();
    expect(screen.getByText('Offline')).toBeOnTheScreen();
    await rerender(view(false));

    await rerender(view(true));

    expect(loadPage).toHaveBeenCalledTimes(outcomes.length + 1);
    expect(screen.getByText('Offline')).toBeOnTheScreen();
    expect(retry()).toBeBusy();
    await act(() => page.resolve(first));
    expect(screen.queryByText('Offline')).toBeNull();
    expect(rowText('Completed')).toBeOnTheScreen();
  },
);

test('a refocus while page two loads refreshes once and drops the late page', async () => {
  const pageTwo = deferredPage();
  const refreshed = deferredPage();
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(pageTwo.promise)
    .mockReturnValueOnce(refreshed.promise);
  const view = (focused: boolean) => (
    <RideHistoryContainer as="rider" loadPage={loadPage} focused={focused} />
  );
  const { rerender } = await render(view(true));
  await reachListEnd();
  await rerender(view(false));

  await rerender(view(true));

  expect(loadPage.mock.calls).toEqual([
    ['rider'],
    ['rider', 'page-2'],
    ['rider'],
  ]);
  await act(() => refreshed.resolve({ items: [completed], nextCursor: null }));
  await act(() => pageTwo.resolve(last));
  expect(screen.getAllByLabelText(/Completed, Remork/)).toHaveLength(1);
  expect(rowText('Cancelled')).toBeNull();
});

test('a refocus during a pull to refresh sends no second request', async () => {
  const refreshed = deferredPage();
  const loadPage = jest
    .fn(() => refreshed.promise)
    .mockResolvedValueOnce(first);
  const view = (focused: boolean) => (
    <RideHistoryContainer as="rider" loadPage={loadPage} focused={focused} />
  );
  const { rerender } = await render(view(true));
  await pullToRefresh();
  await rerender(view(false));
  await rerender(view(true));

  expect(loadPage).toHaveBeenCalledTimes(2);
  await act(() => refreshed.resolve(first));
});

test.each([undefined, true])(
  'mounting with focused=%s loads page one once',
  async focused => {
    const loadPage = jest.fn(async () => first);
    const view = (
      <RideHistoryContainer as="rider" loadPage={loadPage} focused={focused} />
    );
    const { rerender } = await render(view);
    await rerender(view);

    expect(loadPage).toHaveBeenCalledTimes(1);
  },
);

test('a refresh ignores the old page and can request the same cursor after it settles', async () => {
  const oldPage = deferredPage();
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(oldPage.promise)
    .mockResolvedValueOnce({ items: [unmatched], nextCursor: 'page-2' })
    .mockResolvedValueOnce({ items: [completed], nextCursor: null });
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
  await reachListEnd();
  await pullToRefresh();
  expect(rowText('No driver found')).toBeOnTheScreen();
  await reachListEnd();

  expect(loadPage.mock.calls).toEqual([
    ['rider'],
    ['rider', 'page-2'],
    ['rider'],
  ]);
  await act(() => oldPage.resolve(last));
  expect(loadPage).toHaveBeenLastCalledWith('rider', 'page-2');
  expect(loadPage).toHaveBeenCalledTimes(4);
  expect(rowText('Cancelled')).toBeNull();
  expect(rowText('Completed')).toBeOnTheScreen();
});

test.each([
  ['rider', 'No rides yet', 'Finished rides will appear here.'],
  ['driver', 'No trips yet', 'Finished trips will appear here.'],
] as const)(
  'shows the %s empty title and one line when there is no history',
  async (as, title, body) => {
    await render(
      <RideHistoryContainer as={as} loadPage={async () => empty} />,
    );

    expect(screen.getByText(title)).toBeOnTheScreen();
    expect(screen.getByText(body)).toBeOnTheScreen();
  },
);

test('keeps the list edge to edge and puts the inset on its content', async () => {
  await render(
    <RideHistoryContainer as="rider" loadPage={async () => first} />,
  );

  expect(
    StyleSheet.flatten(list().props.contentContainerStyle),
  ).toMatchObject({ padding: spacing.md });
  const wrapper = StyleSheet.flatten(screenWrapper()?.props.style);
  expect(wrapper).toMatchObject({ flex: 1 });
  expect(wrapper).not.toHaveProperty('padding');
});

test('ignores the pending rider response after switching to driver history', async () => {
  const rider = deferredPage();
  const driver = deferredPage();
  const loadPage = jest
    .fn()
    .mockReturnValueOnce(rider.promise)
    .mockReturnValueOnce(driver.promise);
  const { rerender } = await render(
    <RideHistoryContainer as="rider" loadPage={loadPage} />,
  );

  await rerender(<RideHistoryContainer as="driver" loadPage={loadPage} />);
  expect(loadPage.mock.calls).toEqual([['rider'], ['driver']]);
  await act(() => rider.resolve(first));
  expect(rowText('Completed')).toBeNull();

  await act(() => driver.resolve(last));
  expect(rowText('Cancelled')).toBeOnTheScreen();
});

test.each([
  [500, 'Could not load your rides.'],
  [0, 'Offline'],
])(
  'shows first-page failure for status %i and retries from the start',
  async (status, message) => {
    const page = deferredPage();
    const loadPage = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(status, null))
      .mockReturnValueOnce(page.promise);
    await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);

    expect(screen.getByText(message)).toBeOnTheScreen();
    await fireEvent.press(retry());
    expect(retry()).toBeBusy();
    expect(retry()).toBeDisabled();
    await fireEvent.press(retry());
    expect(loadPage.mock.calls).toEqual([['rider'], ['rider']]);
    await act(() => page.resolve(first));
    expect(screen.queryByText(message)).toBeNull();
    expect(rowText('Completed')).toBeOnTheScreen();
  },
);

test('keeps rows on a next-page failure and retries only the failed cursor', async () => {
  const page = deferredPage();
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new ApiError(500, null))
    .mockReturnValueOnce(page.promise);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);
  await reachListEnd();

  expect(rowText('Completed')).toBeOnTheScreen();
  expect(screen.getByText('Could not load more rides.')).toBeOnTheScreen();
  await reachListEnd();
  expect(loadPage).toHaveBeenCalledTimes(2);

  await fireEvent.press(retry());
  expect(retry()).toBeBusy();
  expect(retry()).toBeDisabled();
  await fireEvent.press(retry());
  expect(loadPage.mock.calls).toEqual([
    ['rider'],
    ['rider', 'page-2'],
    ['rider', 'page-2'],
  ]);
  await act(() => page.resolve(last));
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(rowText('Completed')).toBeOnTheScreen();
  expect(rowText('Cancelled')).toBeOnTheScreen();
});

test('shows Offline in the footer when the next page fails with status 0', async () => {
  const loadPage = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new ApiError(0, null));
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);

  await reachListEnd();

  expect(rowText('Completed')).toBeOnTheScreen();
  expect(screen.getByText('Offline')).toBeOnTheScreen();
  expect(list().props.ListFooterComponent).toBeDefined();
  expect(retry()).toBeEnabled();
});

test('shows the loading-more progressbar while page two is pending', async () => {
  const page = deferredPage();
  const loadPage = jest.fn(() => page.promise).mockResolvedValueOnce(first);
  await render(<RideHistoryContainer as="rider" loadPage={loadPage} />);

  await reachListEnd();

  const progressbar = () =>
    screen.queryByRole('progressbar', { name: 'Loading rides…' });
  expect(progressbar()).toBeOnTheScreen();
  await act(() => page.resolve(last));
  expect(progressbar()).toBeNull();
});
