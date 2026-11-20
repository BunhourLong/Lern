import type { Money, Receipt } from '@lern/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { StrictMode } from 'react';
import { LanguageContext } from '../../i18n';
import { ApiError } from '../../services/api.service';
import { createAppConfigStore } from '../../stores/app-config.store';
import ReceiptContainer from './ReceiptContainer';

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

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

function deferredReceipt() {
  let resolve!: (value: Receipt) => void;
  const promise = new Promise<Receipt>(done => (resolve = done));
  return { promise, resolve };
}

function showReceipt(
  loadReceipt: (rideId: string) => Promise<Receipt> = async () => receipt,
  appConfig = createAppConfigStore(),
) {
  return render(
    <ReceiptContainer
      rideId={receipt.rideId}
      loadReceipt={loadReceipt}
      appConfig={appConfig}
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
    />,
  );
  await act(() => pending.resolve(receipt));

  expect(loadReceipt.mock.calls).toEqual([[receipt.rideId], [newRideId]]);
  expect(screen.getByText('Motorbike')).toBeOnTheScreen();
  expect(screen.queryByText('Remork')).toBeNull();
});
