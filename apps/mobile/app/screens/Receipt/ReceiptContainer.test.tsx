import type { Money, Rating, Receipt } from '@lern/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { StrictMode } from 'react';
import { useColorScheme } from 'react-native';
import { spacing, themes, touch } from '@theme';
import { LanguageContext } from '../../i18n';
import { ApiError } from '../../services/api.service';
import { createAppConfigStore } from '../../stores/app-config.store';
import ReceiptContainer from './ReceiptContainer';

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

jest.mock('react-native/Libraries/Utilities/useColorScheme', () => ({
  default: jest.fn(() => 'light'),
}));

beforeEach(() => jest.mocked(useColorScheme).mockReturnValue('light'));

const khr = (amountMinor: number): Money => ({ amountMinor, currency: 'KHR' });
const receipt: Receipt = {
  rideId: '00000000-0000-4000-8000-000000000001',
  vehicleType: 'remork',
  pickup: { lat: 11.55, lng: 104.92 },
  dropoff: { lat: 11.54, lng: 104.92 },
  completedAt: '2026-11-20T17:00:00.000Z',
  distanceM: 3449,
  durationS: 719,
  surgeBp: 10_000,
  lines: { trip: khr(4000), surge: khr(0), bookingFee: khr(1000) },
  total: khr(5000),
  driver: null,
};
const includeHidden = { includeHiddenElements: true };
const deadline = Date.parse(receipt.completedAt) + 7 * 24 * 60 * 60 * 1000;
const rateRide = async (
  rideId: string,
  rating: { stars: number; comment?: string },
): Promise<Rating> => ({
  rideId,
  stars: rating.stars,
  comment: rating.comment ?? null,
});

function deferredReceipt() {
  let resolve!: (value: Receipt) => void;
  const promise = new Promise<Receipt>(done => (resolve = done));
  return { promise, resolve };
}

function showReceipt(
  loadReceipt: (rideId: string) => Promise<Receipt> = async () => receipt,
  appConfig = createAppConfigStore(),
  options: {
    rate?: typeof rateRide;
    now?: () => number;
  } = {},
) {
  return render(
    <ReceiptContainer
      rideId={receipt.rideId}
      loadReceipt={loadReceipt}
      appConfig={appConfig}
      rate={options.rate ?? rateRide}
      now={options.now ?? (() => deadline - 1)}
    />,
  );
}

test('loads the requested ride and displays its local completion time and fare breakdown', async () => {
  const pending = deferredReceipt();
  const loadReceipt = jest.fn(() => pending.promise);
  await showReceipt(loadReceipt);

  expect(screen.getByText('Loading receipt…')).toBeOnTheScreen();
  expect(loadReceipt).toHaveBeenCalledWith(receipt.rideId);
  await act(() => pending.resolve(receipt));

  expect(screen.queryByText('Loading receipt…')).toBeNull();
  expect(screen.getByText('21 November 2026, 00:00')).toBeOnTheScreen();
  expect(screen.getByText('Remork')).toBeOnTheScreen();
  for (const text of [
    'Trip',
    '4,000 ៛',
    'Booking fee',
    '1,000 ៛',
  ]) {
    expect(screen.getByText(text)).toBeOnTheScreen();
  }
  expect(screen.getByText('Total', includeHidden)).toBeOnTheScreen();
  expect(screen.getByText('5,000 ៛', includeHidden)).toBeOnTheScreen();
  expect(screen.queryByText('Surge')).toBeNull();
  expect(screen.queryByText('Commission')).toBeNull();
  expect(screen.queryByText('Your earnings')).toBeNull();
});

test('indents the date and metrics to the fare row text', async () => {
  await showReceipt();
  expect(screen.getByText('21 November 2026, 00:00').parent).toHaveStyle({
    paddingHorizontal: spacing.md,
  });
  expect(screen.getByText('3.4 km').parent).toHaveStyle({
    paddingHorizontal: spacing.md,
  });
});

test('shows the positive surge and the driver’s commission and earnings', async () => {
  const loadReceipt = jest.fn(async () => ({
    ...receipt,
    surgeBp: 12_500,
    lines: { ...receipt.lines, surge: khr(1000) },
    total: khr(6000),
    driver: { commission: khr(1200), earnings: khr(4800) },
  }));
  await showReceipt(loadReceipt);

  for (const text of [
    'Surge',
    'Commission',
    '1,200 ៛',
    'Your earnings',
    '4,800 ៛',
  ]) {
    expect(screen.getByText(text)).toBeOnTheScreen();
  }
  expect(screen.getAllByText('1,000 ៛')).toHaveLength(2);
});

test('shows an approximate USD total when the exchange rate becomes available for KHR', async () => {
  const appConfig = createAppConfigStore();
  await showReceipt(undefined, appConfig);

  expect(screen.getByText('5,000 ៛', includeHidden)).toBeOnTheScreen();
  expect(screen.queryByText(/≈/, includeHidden)).toBeNull();
  await act(() => appConfig.getState().setKhrPerUsd(4000));
  expect(screen.getByText('≈ $1.25', includeHidden)).toBeOnTheScreen();
});

test.each([
  [null, 'Total, 5,000 ៛'],
  [4000, 'Total, 5,000 ៛, ≈ $1.25'],
])(
  'announces the Total as one element with an exchange rate of %s',
  async (rate, label) => {
    const appConfig = createAppConfigStore();
    if (rate !== null) appConfig.getState().setKhrPerUsd(rate);
    await showReceipt(undefined, appConfig);

    expect(screen.getByLabelText(label)).toHaveProp('accessible', true);
    expect(screen.queryByText('Total')).toBeNull();
    expect(screen.queryByText('5,000 ៛')).toBeNull();
    expect(screen.queryByText('≈ $1.25')).toBeNull();
  },
);

test('shows a USD total without an approximation even with an exchange rate', async () => {
  const appConfig = createAppConfigStore();
  appConfig.getState().setKhrPerUsd(4000);
  const loadReceipt = jest.fn(
    async (): Promise<Receipt> => ({
      ...receipt,
      total: { amountMinor: 125, currency: 'USD' },
    }),
  );
  await showReceipt(loadReceipt, appConfig);

  expect(screen.getByText('$1.25', includeHidden)).toBeOnTheScreen();
  expect(screen.queryByText(/≈/, includeHidden)).toBeNull();
});

test.each([
  [0, 0, '0.0 km', '0 min'],
  [3449, 689, '3.4 km', '11 min'],
  [3450, 690, '3.5 km', '12 min'],
  [9950, 750, '10.0 km', '13 min'],
])(
  'formats %i m and %i s as %s and %s',
  async (distanceM, durationS, distance, duration) => {
    await showReceipt(
      jest.fn(async () => ({ ...receipt, distanceM, durationS })),
    );

    expect(screen.getByText(distance)).toBeOnTheScreen();
    expect(screen.getByText(duration)).toBeOnTheScreen();
  },
);

test('localizes distance and duration in Khmer', async () => {
  await render(
    <LanguageContext.Provider value="km">
      <ReceiptContainer
        rideId={receipt.rideId}
        loadReceipt={async () => receipt}
        appConfig={createAppConfigStore()}
        rate={rateRide}
      />
    </LanguageContext.Provider>,
  );

  expect(screen.getByText('3.4 គីឡូម៉ែត្រ')).toBeOnTheScreen();
  expect(screen.getByText('12 នាទី')).toBeOnTheScreen();
});

test.each([
  [500, 'Could not load the receipt.'],
  [0, 'Offline'],
])(
  'offers Retry after status %i and loads the receipt on retry',
  async (status, message) => {
    const pending = deferredReceipt();
    const loadReceipt = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(status, null))
      .mockReturnValueOnce(pending.promise);
    await showReceipt(loadReceipt);

    expect(screen.getByText(message)).toBeOnTheScreen();
    await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Loading receipt…')).toBeOnTheScreen();
    expect(loadReceipt.mock.calls).toEqual([
      [receipt.rideId],
      [receipt.rideId],
    ]);
    await act(() => pending.resolve(receipt));

    expect(screen.queryByText(message)).toBeNull();
    expect(screen.getByText('Total', includeHidden)).toBeOnTheScreen();
  },
);

test('a late receipt from before Retry never replaces the retried receipt', async () => {
  const stale = deferredReceipt();
  const retry = deferredReceipt();
  // StrictMode replays the initial effect, leaving an earlier request pending.
  const loadReceipt = jest
    .fn()
    .mockReturnValueOnce(stale.promise)
    .mockRejectedValueOnce(new ApiError(500, null))
    .mockReturnValueOnce(retry.promise);
  await render(
    <StrictMode>
      <ReceiptContainer
        rideId={receipt.rideId}
        loadReceipt={loadReceipt}
        appConfig={createAppConfigStore()}
        rate={rateRide}
      />
    </StrictMode>,
  );

  expect(screen.getByText('Could not load the receipt.')).toBeOnTheScreen();
  expect(loadReceipt).toHaveBeenCalledTimes(2);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(screen.getByText('Loading receipt…')).toBeOnTheScreen();
  expect(loadReceipt).toHaveBeenCalledTimes(3);
  await act(() => retry.resolve({ ...receipt, vehicleType: 'moto' }));
  expect(screen.getByText('Motorbike')).toBeOnTheScreen();

  await act(() => stale.resolve(receipt));
  expect(screen.getByText('Motorbike')).toBeOnTheScreen();
  expect(screen.queryByText('Remork')).toBeNull();
});

test('a late receipt for a replaced ride never appears over the current ride', async () => {
  const pending = deferredReceipt();
  const newRideId = '00000000-0000-4000-8000-000000000002';
  const appConfig = createAppConfigStore();
  const loadReceipt = jest
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({
      ...receipt,
      rideId: newRideId,
      vehicleType: 'moto',
    });
  const view = await showReceipt(loadReceipt, appConfig);
  await view.rerender(
    <ReceiptContainer
      rideId={newRideId}
      loadReceipt={loadReceipt}
      appConfig={appConfig}
      rate={rateRide}
    />,
  );
  await act(() => pending.resolve(receipt));

  expect(loadReceipt.mock.calls).toEqual([[receipt.rideId], [newRideId]]);
  expect(screen.getByText('Motorbike')).toBeOnTheScreen();
  expect(screen.queryByText('Remork')).toBeNull();
});

const ratingControl = () => screen.getByRole('adjustable', { name: 'Rating' });
const comment = () => screen.getByLabelText('Comment (optional)');
const sendRating = () => screen.getByRole('button', { name: 'Send rating' });
const star = (stars: number) =>
  screen.getByRole('button', { name: `${stars} of 5 stars`, ...includeHidden });
const adjust = (actionName: 'increment' | 'decrement') =>
  fireEvent(ratingControl(), 'accessibilityAction', {
    nativeEvent: { actionName },
  });

test.each([
  [-1, true],
  [0, false],
  [1, false],
])(
  'shows the rating form at %i ms relative to the deadline only when eligible',
  async (offset, visible) => {
    await showReceipt(undefined, undefined, { now: () => deadline + offset });

    if (visible) {
      expect(ratingControl()).toHaveAccessibilityValue({
        min: 1,
        max: 5,
        now: 0,
        text: 'No rating',
      });
      expect(comment()).toHaveProp('maxLength', 500);
      expect(comment()).toHaveProp('multiline', true);
      expect(sendRating()).toBeDisabled();
    } else {
      expect(screen.queryByRole('adjustable')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Send rating' })).toBeNull();
    }
  },
);

test('keeps an eligible form and its rating result after the local deadline passes', async () => {
  const now = jest.fn(() => deadline - 1);
  const rate = jest.fn(rateRide);
  await showReceipt(undefined, undefined, { now, rate });
  expect(ratingControl()).toBeOnTheScreen();

  now.mockReturnValue(deadline + 1);
  await fireEvent.press(star(3));

  expect(ratingControl()).toHaveAccessibilityValue({ now: 3 });
  await fireEvent.press(sendRating());
  expect(rate).toHaveBeenCalledWith(receipt.rideId, { stars: 3 });
  expect(screen.getByText('Thanks for rating')).toBeOnTheScreen();
});

test('sends the ride rating and trimmed comment, then reads back the chosen stars', async () => {
  const rate = jest.fn(rateRide);
  await showReceipt(undefined, undefined, { rate });
  await fireEvent.press(sendRating());
  expect(rate).not.toHaveBeenCalled();
  await fireEvent.press(star(4));
  await fireEvent.changeText(comment(), '  Smooth ride!  ');
  await fireEvent.press(sendRating());

  expect(rate).toHaveBeenCalledWith(receipt.rideId, {
    stars: 4,
    comment: 'Smooth ride!',
  });
  expect(screen.getByText('Thanks for rating')).toHaveProp(
    'accessibilityLiveRegion',
    'polite',
  );
  expect(screen.getByLabelText('Your rating: 4 of 5 stars')).toHaveProp(
    'accessible',
    true,
  );
  expect(screen.getAllByText('★', includeHidden)).toHaveLength(4);
  expect(screen.queryByText('★')).toBeNull();
  expect(screen.queryByRole('adjustable')).toBeNull();
  expect(screen.queryByLabelText('Comment (optional)')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send rating' })).toBeNull();
});

test.each([
  ['ALREADY_RATED', 'You already rated this ride.'],
  [
    'RATING_WINDOW_CLOSED',
    'Rating closed: rides can be rated for 7 days after they end.',
  ],
])(
  'shows %s as a read-only state and omits a blank comment',
  async (code, message) => {
    const rate = jest
      .fn(rateRide)
      .mockRejectedValue(new ApiError(409, { code }));
    await showReceipt(undefined, undefined, { rate });
    await fireEvent.press(star(1));
    await fireEvent.changeText(comment(), '   ');
    await fireEvent.press(sendRating());

    expect(rate).toHaveBeenCalledWith(receipt.rideId, { stars: 1 });
    expect(screen.getByText(message)).toHaveProp(
      'accessibilityLiveRegion',
      'polite',
    );
    expect(screen.queryByRole('adjustable')).toBeNull();
    expect(screen.queryByLabelText('Comment (optional)')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send rating' })).toBeNull();
  },
);

test('keeps the stars and comment offline and lets the rider send again', async () => {
  const rate = jest.fn(rateRide).mockRejectedValueOnce(new ApiError(0, null));
  await showReceipt(undefined, undefined, { rate });
  await fireEvent.press(star(2));
  await fireEvent.changeText(comment(), 'My comment');
  await fireEvent.press(sendRating());

  expect(screen.getByText('Offline')).toHaveProp(
    'accessibilityLiveRegion',
    'polite',
  );
  expect(ratingControl()).toHaveAccessibilityValue({ now: 2 });
  expect(comment()).toHaveDisplayValue('My comment');
  expect(sendRating()).toBeEnabled();
  await fireEvent.press(sendRating());
  expect(rate.mock.calls).toEqual([
    [receipt.rideId, { stars: 2, comment: 'My comment' }],
    [receipt.rideId, { stars: 2, comment: 'My comment' }],
  ]);
  expect(screen.getByText('Thanks for rating')).toBeOnTheScreen();
});

test('keeps the form for other errors, including other ride conflicts', async () => {
  const rate = jest
    .fn(rateRide)
    .mockRejectedValue(new ApiError(409, { code: 'RIDE_NOT_COMPLETED' }));
  await showReceipt(undefined, undefined, { rate });
  await fireEvent.press(star(3));
  await fireEvent.press(sendRating());

  expect(screen.getByText("Couldn't send your rating. Try again.")).toHaveProp(
    'accessibilityLiveRegion',
    'polite',
  );
  expect(ratingControl()).toHaveAccessibilityValue({ now: 3 });
  expect(sendRating()).toBeEnabled();
});

test('decrementing an unrated receipt leaves Send rating disabled', async () => {
  await showReceipt();
  await adjust('decrement');

  expect(ratingControl()).toHaveAccessibilityValue({
    now: 0,
    text: 'No rating',
  });
  expect(sendRating()).toBeDisabled();
});

test('exposes one adjustable with bounded steps and hides the five touch targets', async () => {
  jest.mocked(useColorScheme).mockReturnValue('dark');
  await showReceipt();
  expect(screen.getAllByRole('adjustable')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: /of 5 stars/ })).toBeNull();
  expect(ratingControl()).toHaveProp('accessibilityActions', [
    { name: 'increment' },
    { name: 'decrement' },
  ]);
  expect(star(1)).toHaveStyle({ minWidth: touch.min, minHeight: touch.min });
  await adjust('increment');
  expect(ratingControl()).toHaveAccessibilityValue({
    now: 1,
    text: '1 of 5 stars',
  });
  await adjust('decrement');
  expect(ratingControl()).toHaveAccessibilityValue({ now: 1 });
  for (let i = 0; i < 5; i++) await adjust('increment');
  expect(ratingControl()).toHaveAccessibilityValue({
    now: 5,
    text: '5 of 5 stars',
  });
  expect(screen.getAllByText('★', includeHidden)[0]).toHaveStyle({
    color: themes.dark.primary,
  });
  await adjust('decrement');
  expect(ratingControl()).toHaveAccessibilityValue({ now: 4 });
  expect(screen.getByText('☆', includeHidden)).toHaveStyle({
    color: themes.dark.textMuted,
  });
});

test('announces the Khmer rating with a Western 5', async () => {
  await render(
    <LanguageContext.Provider value="km">
      <ReceiptContainer
        rideId={receipt.rideId}
        loadReceipt={async () => receipt}
        appConfig={createAppConfigStore()}
        rate={rateRide}
        now={() => deadline - 1}
      />
    </LanguageContext.Provider>,
  );
  const control = screen.getByRole('adjustable', { name: 'ការវាយតម្លៃ' });
  await fireEvent(control, 'accessibilityAction', {
    nativeEvent: { actionName: 'increment' },
  });

  expect(control).toHaveAccessibilityValue({
    now: 1,
    text: '1 ក្នុងចំណោមផ្កាយ 5',
  });
});

test('caps Dynamic Type on the five glyphs while keeping their touch targets', async () => {
  await showReceipt();
  await fireEvent.press(star(2));

  const glyphs = screen.getAllByText(/^[★☆]$/, includeHidden);
  expect(glyphs).toHaveLength(5);
  for (const glyph of glyphs) {
    expect(glyph).toHaveProp('maxFontSizeMultiplier', 2);
  }
  for (let value = 1; value <= 5; value++) {
    expect(star(value)).toHaveStyle({
      minWidth: touch.min,
      minHeight: touch.min,
    });
  }
});

test('sends only once for two presses before the busy render', async () => {
  const rate = jest.fn(() => new Promise<Rating>(() => {}));
  await showReceipt(undefined, undefined, { rate });
  await fireEvent.press(star(5));
  const button = sendRating();
  await act(async () => {
    await fireEvent.press(button);
    await fireEvent.press(button);
  });

  expect(rate).toHaveBeenCalledTimes(1);
  expect(sendRating()).toBeDisabled();
  expect(sendRating()).toHaveProp('accessibilityState', {
    busy: true,
    disabled: true,
  });
});

test('locks star taps, accessibility adjustments and comment editing while sending', async () => {
  const rate = jest.fn(() => new Promise<Rating>(() => {}));
  await showReceipt(undefined, undefined, { rate });
  await fireEvent.press(star(3));
  await fireEvent.press(sendRating());

  await fireEvent.press(star(5));
  expect(ratingControl()).toHaveAccessibilityValue({ now: 3 });
  await adjust('increment');
  expect(ratingControl()).toHaveAccessibilityValue({ now: 3 });
  await adjust('decrement');
  expect(ratingControl()).toHaveAccessibilityValue({ now: 3 });
  expect(comment()).toHaveProp('editable', false);
});

test('a stale rating result cannot unlock or replace the next ride’s pending form', async () => {
  let resolveFirst!: (value: Rating) => void;
  const first = new Promise<Rating>(resolve => (resolveFirst = resolve));
  const rate = jest
    .fn(rateRide)
    .mockReturnValueOnce(first)
    .mockReturnValue(new Promise<Rating>(() => {}));
  const nextRideId = '00000000-0000-4000-8000-000000000002';
  const loadReceipt = async (rideId: string) => ({ ...receipt, rideId });
  const appConfig = createAppConfigStore();
  const now = () => deadline - 1;
  const view = await showReceipt(loadReceipt, appConfig, { rate, now });
  await fireEvent.press(star(5));
  await fireEvent.press(sendRating());

  await view.rerender(
    <ReceiptContainer
      rideId={nextRideId}
      loadReceipt={loadReceipt}
      appConfig={appConfig}
      rate={rate}
      now={now}
    />,
  );
  await fireEvent.press(star(2));
  const button = sendRating();
  // Deliver the extra press before the busy render can block it.
  await act(async () => {
    await fireEvent.press(button);
    resolveFirst({ rideId: receipt.rideId, stars: 5, comment: null });
    await first;
    await fireEvent.press(button);
  });

  expect(rate.mock.calls).toEqual([
    [receipt.rideId, { stars: 5 }],
    [nextRideId, { stars: 2 }],
  ]);
  expect(ratingControl()).toHaveAccessibilityValue({ now: 2 });
  expect(sendRating()).toBeDisabled();
  expect(screen.queryByText('Thanks for rating')).toBeNull();
});
