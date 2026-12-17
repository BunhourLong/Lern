import type { Earnings } from '@lern/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import {
  RefreshControl,
  StyleSheet,
  useColorScheme,
} from 'react-native';
import { spacing, themes } from '@theme';
import { InteractionContext } from '../../hooks/use-interaction';
import { LanguageContext } from '../../i18n';
import { ApiError } from '../../services/api.service';
import EarningsContainer from './EarningsContainer';

jest.mock('react-native/Libraries/Utilities/useColorScheme', () => ({
  default: jest.fn(),
}));
jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

const dayQuery = { by: 'day', from: '2026-11-15', to: '2026-11-21' };
const weekQuery = { by: 'week', from: '2026-09-28', to: '2026-11-21' };
const now = () => Date.parse('2026-11-20T17:00:00Z');
const first: Earnings = {
  buckets: [
    {
      start: '2026-11-20',
      rides: 1,
      fare: { amountMinor: 30000, currency: 'KHR' },
      commission: { amountMinor: 5100, currency: 'KHR' },
      earnings: { amountMinor: 24900, currency: 'KHR' },
    },
  ],
};
const empty: Earnings = { buckets: [] };
const earnedLabel =
  '20 November, 1 trip, Earnings 24,900 ៛, Fare 30,000 ៛, Commission 5,100 ៛';
const zeroLabel =
  /^\d+ November, 0 trips, Earnings 0 ៛, Fare 0 ៛, Commission 0 ៛$/;
const tab = (name: string) => screen.getByRole('tab', { name });
const button = (name: string) => screen.getByRole('button', { name });
const retry = () => button('Try again');
const scroll = () => screen.getByTestId('earnings-scroll');
// Screen's wrapper View: the first host View above the scroller.
const screenWrapper = () => {
  let node = scroll().parent;
  while (node && node.type !== 'View') node = node.parent;
  return node;
};

beforeEach(() => jest.mocked(useColorScheme).mockReturnValue('light'));

function deferredEarnings() {
  let resolve!: (earnings: Earnings) => void;
  const promise = new Promise<Earnings>(done => (resolve = done));
  return { promise, resolve };
}

function pullToRefresh() {
  const control = scroll().props.refreshControl;
  expect(control.type).toBe(RefreshControl);
  return act(() => {
    control.props.onRefresh();
  });
}

test('wraps the period tabs so a long label stays on one line and the scroller keeps its own inset', async () => {
  await render(
    <EarningsContainer
      loadEarnings={async () => empty}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
    />,
  );

  const [tablist] = screen.container.queryAll(
    node =>
      node.type === 'View' && node.props.accessibilityRole === 'tablist',
  );
  expect(StyleSheet.flatten(tablist.props.style)).toMatchObject({
    flexWrap: 'wrap',
  });
  for (const name of ['Day', 'Week']) {
    expect(StyleSheet.flatten(tab(name).props.style)).toMatchObject({
      flexGrow: 1,
      flexBasis: 'auto',
    });
  }
  expect(
    StyleSheet.flatten(scroll().props.contentContainerStyle),
  ).toMatchObject({ padding: spacing.md, gap: spacing.md });
  const wrapper = StyleSheet.flatten(screenWrapper()?.props.style);
  expect(wrapper).toMatchObject({ flex: 1 });
  expect(wrapper).not.toHaveProperty('padding');
});

test('loads the injected Phnom Penh day range and exposes each bucket as one labelled element', async () => {
  const pending = deferredEarnings();
  const loadEarnings = jest.fn(() => pending.promise);
  await render(
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
    />,
  );

  expect(loadEarnings).toHaveBeenCalledWith(dayQuery);
  expect(
    screen.getByRole('progressbar', { name: 'Loading earnings…' }),
  ).toBeBusy();
  expect(
    screen.container.queryAll(
      node => node.props.accessibilityRole === 'tablist',
    ),
  ).toHaveLength(1);
  expect(tab('Day')).toBeSelected();
  expect(tab('Week')).not.toBeSelected();
  await act(() => pending.resolve(first));

  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getAllByLabelText(zeroLabel)).toHaveLength(6);
  expect(screen.getAllByLabelText(earnedLabel)).toHaveLength(1);
  const bucket = screen.getByLabelText(earnedLabel);
  expect(bucket).toHaveProp('accessible', true);
  expect(bucket).toHaveStyle({ paddingHorizontal: spacing.md });
});

test('switches to Week, drops a late Day result, and reads the clock once per load', async () => {
  const day = deferredEarnings();
  const loadEarnings = jest
    .fn(async () => empty)
    .mockReturnValueOnce(day.promise);
  const clock = jest.fn(now);
  await render(
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={clock}
    />,
  );

  await fireEvent.press(tab('Week'));
  expect(loadEarnings).toHaveBeenLastCalledWith(weekQuery);
  expect(tab('Week')).toBeSelected();
  expect(tab('Day')).not.toBeSelected();
  expect(screen.getAllByLabelText(/^Week of .*0 trips/)).toHaveLength(8);
  await act(() => day.resolve(first));
  expect(screen.queryByLabelText(earnedLabel)).toBeNull();
  expect(screen.getAllByLabelText(/^Week of .*0 trips/)).toHaveLength(8);
  await fireEvent.press(tab('Week'));
  expect(clock).toHaveBeenCalledTimes(2);
});

test.each([
  [0, 'Offline'],
  [500, "Couldn't load earnings."],
])(
  'shows the first error for status %i and retries with the current date',
  async (status, message) => {
    const pending = deferredEarnings();
    const loadEarnings = jest
      .fn(() => pending.promise)
      .mockRejectedValueOnce(new ApiError(status, null));
    const clock = jest
      .fn(now)
      .mockReturnValueOnce(now())
      .mockReturnValue(Date.parse('2026-11-21T17:00:00Z'));
    await render(
      <EarningsContainer
        loadEarnings={loadEarnings}
        showRiderHistory={false}
        onOpenHistory={jest.fn()}
        now={clock}
      />,
    );

    expect(screen.getByText(message)).toHaveProp(
      'accessibilityLiveRegion',
      'polite',
    );
    await fireEvent.press(retry());
    expect(screen.getByText(message)).toBeOnTheScreen();
    expect(retry()).toBeBusy();
    expect(retry()).toBeDisabled();
    expect(
      screen.queryByRole('progressbar', { name: 'Loading earnings…' }),
    ).toBeNull();
    await fireEvent.press(retry());
    expect(loadEarnings).toHaveBeenCalledTimes(2);
    expect(loadEarnings).toHaveBeenLastCalledWith({
      by: 'day',
      from: '2026-11-16',
      to: '2026-11-22',
    });
    await act(() => pending.resolve(empty));
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.getAllByLabelText(zeroLabel)).toHaveLength(7);
  },
);

test('keeps rows after a failed refresh and retries as a refresh', async () => {
  const pending = deferredEarnings();
  const loadEarnings = jest
    .fn(() => pending.promise)
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new ApiError(0, null));
  await render(
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
    />,
  );
  await pullToRefresh();
  expect(screen.getByLabelText(earnedLabel)).toBeOnTheScreen();
  expect(screen.getByText('Offline')).toHaveProp(
    'accessibilityLiveRegion',
    'polite',
  );

  await fireEvent.press(retry());
  expect(scroll().props.refreshControl.props.refreshing).toBe(true);
  expect(screen.getByLabelText(earnedLabel)).toBeOnTheScreen();
  expect(retry()).toBeDisabled();
  await act(() => pending.resolve(empty));

  expect(loadEarnings.mock.calls).toEqual([[dayQuery], [dayQuery], [dayQuery]]);
  expect(screen.queryByLabelText(earnedLabel)).toBeNull();
  expect(screen.queryByText('Offline')).toBeNull();
});

test('a mode switch drops a late refresh error', async () => {
  let reject!: (error: Error) => void;
  const refreshing = new Promise<Earnings>((_, fail) => (reject = fail));
  const loadEarnings = jest
    .fn(async () => empty)
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(refreshing);
  await render(
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
    />,
  );
  await pullToRefresh();
  await fireEvent.press(tab('Week'));
  await act(() => reject(new ApiError(0, null)));

  expect(screen.queryByText('Offline')).toBeNull();
  expect(screen.getAllByLabelText(/^Week of .*0 trips/)).toHaveLength(8);
});

test('refreshes the selected period when its tab regains focus and keeps rows while it loads', async () => {
  const refreshed = deferredEarnings();
  const loadEarnings = jest
    .fn(async () => empty)
    .mockResolvedValueOnce(empty)
    .mockResolvedValueOnce({
      buckets: [{ ...first.buckets[0], start: '2026-11-16' }],
    })
    .mockReturnValueOnce(refreshed.promise);
  const view = (focused: boolean) => (
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
      focused={focused}
    />
  );
  const { rerender } = await render(view(true));
  await fireEvent.press(tab('Week'));
  await rerender(view(true));
  await rerender(view(false));
  expect(loadEarnings).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText(/^Week of .*1 trip,/)).toBeOnTheScreen();

  await rerender(view(true));

  expect(loadEarnings.mock.calls).toEqual([
    [dayQuery],
    [weekQuery],
    [weekQuery],
  ]);
  expect(scroll().props.refreshControl.props.refreshing).toBe(true);
  expect(tab('Week')).toBeSelected();
  expect(screen.getByLabelText(/^Week of .*1 trip,/)).toBeOnTheScreen();
  await act(() => refreshed.resolve(empty));
  expect(scroll().props.refreshControl.props.refreshing).toBe(false);
  expect(screen.queryByLabelText(/^Week of .*1 trip,/)).toBeNull();
  expect(screen.getAllByLabelText(/^Week of .*0 trips/)).toHaveLength(8);
});

test('a refocus while earnings are loading sends no second request', async () => {
  const pending = deferredEarnings();
  const loadEarnings = jest.fn(() => pending.promise);
  const view = (focused: boolean) => (
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
      focused={focused}
    />
  );
  const { rerender } = await render(view(true));
  await rerender(view(false));
  await rerender(view(true));

  expect(loadEarnings).toHaveBeenCalledTimes(1);
  await act(() => pending.resolve(first));
  expect(screen.getByLabelText(earnedLabel)).toBeOnTheScreen();
});

test('a refocus after a failed first load keeps the error and its retry button', async () => {
  const pending = deferredEarnings();
  const loadEarnings = jest
    .fn(() => pending.promise)
    .mockRejectedValueOnce(new ApiError(0, null));
  const view = (focused: boolean) => (
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
      focused={focused}
    />
  );
  const { rerender } = await render(view(true));
  expect(screen.getByText('Offline')).toBeOnTheScreen();
  await rerender(view(false));

  await rerender(view(true));

  expect(loadEarnings).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Offline')).toBeOnTheScreen();
  expect(retry()).toBeBusy();
  await act(() => pending.resolve(first));
  expect(screen.queryByText('Offline')).toBeNull();
  expect(screen.getByLabelText(earnedLabel)).toBeOnTheScreen();
});

test('a refocus during a pull to refresh sends no second request', async () => {
  const refreshed = deferredEarnings();
  const loadEarnings = jest
    .fn(() => refreshed.promise)
    .mockResolvedValueOnce(first);
  const view = (focused: boolean) => (
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={now}
      focused={focused}
    />
  );
  const { rerender } = await render(view(true));
  await pullToRefresh();
  await rerender(view(false));
  await rerender(view(true));

  expect(loadEarnings).toHaveBeenCalledTimes(2);
  await act(() => refreshed.resolve(first));
});

test.each([undefined, true])(
  'mounting with focused=%s loads earnings once',
  async focused => {
    const loadEarnings = jest.fn(async () => first);
    const view = (
      <EarningsContainer
        loadEarnings={loadEarnings}
        showRiderHistory={false}
        onOpenHistory={jest.fn()}
        now={now}
        focused={focused}
      />
    );
    const { rerender } = await render(view);
    await rerender(view);

    expect(loadEarnings).toHaveBeenCalledTimes(1);
  },
);

test('a refresh replaces an in-flight load and uses the new Phnom Penh date', async () => {
  const old = deferredEarnings();
  const loadEarnings = jest.fn(async () => empty).mockReturnValueOnce(old.promise);
  const clock = jest
    .fn(now)
    .mockReturnValueOnce(now())
    .mockReturnValue(Date.parse('2026-11-21T17:00:00Z'));

  await render(
    <EarningsContainer
      loadEarnings={loadEarnings}
      showRiderHistory={false}
      onOpenHistory={jest.fn()}
      now={clock}
    />,
  );
  await pullToRefresh();
  expect(loadEarnings).toHaveBeenLastCalledWith({
    by: 'day',
    from: '2026-11-16',
    to: '2026-11-22',
  });
  await act(() => old.resolve(first));

  expect(screen.queryByLabelText(earnedLabel)).toBeNull();
  expect(screen.getByLabelText(/^22 November, 0 trips/)).toBeOnTheScreen();
});

test.each([false, true])(
  'opens the history allowed by showRiderHistory=%s',
  async showRiderHistory => {
    const onOpenHistory = jest.fn();
    await render(
      <EarningsContainer
        loadEarnings={async () => empty}
        showRiderHistory={showRiderHistory}
        onOpenHistory={onOpenHistory}
        now={now}
      />,
    );

    const chevrons = screen.getAllByText('›', { includeHiddenElements: true });
    expect(chevrons).toHaveLength(showRiderHistory ? 2 : 1);
    for (const chevron of chevrons) {
      expect(chevron).toHaveStyle({
        color: themes.light.textMuted,
        flexShrink: 0,
      });
    }
    expect(screen.queryByText('›')).toBeNull();
    await fireEvent.press(button('Your trips'));
    expect(onOpenHistory).toHaveBeenCalledWith('driver');
    if (showRiderHistory) {
      await fireEvent.press(button('Your rides'));
      expect(onOpenHistory).toHaveBeenLastCalledWith('rider');
    } else {
      expect(screen.queryByRole('button', { name: 'Your rides' })).toBeNull();
    }
  },
);

test('blocks mode and history presses when interaction is denied', async () => {
  const loadEarnings = jest.fn(async () => empty);
  const onOpenHistory = jest.fn();
  await render(
    <InteractionContext.Provider value={() => false}>
      <EarningsContainer
        loadEarnings={loadEarnings}
        showRiderHistory
        onOpenHistory={onOpenHistory}
        now={now}
      />
    </InteractionContext.Provider>,
  );

  await fireEvent.press(tab('Week'));
  await fireEvent.press(button('Your trips'));
  await fireEvent.press(button('Your rides'));
  expect(loadEarnings).toHaveBeenCalledTimes(1);
  expect(tab('Day')).toBeSelected();
  expect(onOpenHistory).not.toHaveBeenCalled();
});

test('renders the selected period and bucket dates in Khmer dark mode', async () => {
  jest.mocked(useColorScheme).mockReturnValue('dark');
  await render(
    <LanguageContext.Provider value="km">
      <EarningsContainer
        loadEarnings={async () => first}
        showRiderHistory
        onOpenHistory={jest.fn()}
        now={now}
      />
    </LanguageContext.Provider>,
  );

  expect(screen.getByRole('tab', { selected: true })).toBeOnTheScreen();
  expect(screen.getByLabelText(/^20 វិច្ឆិកា, 1 /)).toBeOnTheScreen();
});
