import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { PinCheck } from '../../services/pin-lock.service';
import { AppPinContainer, type PinActions } from './AppPinContainer';

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

// The wait a wrong PIN starts, as the core reports it to the lock screen
let wait = 0;
beforeEach(() => {
  wait = 0;
});

async function setup(disableLock: (pin: string) => Promise<PinCheck>) {
  const core: PinActions = {
    enableLock: jest.fn(async () => undefined),
    unlock: jest.fn(async () => ({ ok: true as const })),
    disableLock: jest.fn(disableLock),
    interruptPinCheck: jest.fn(),
    pinWaitMs: () => wait,
    signOut: jest.fn(async () => undefined),
  };
  const onSuccess = jest.fn();
  const onCancel = jest.fn();
  await render(
    <AppPinContainer
      core={core}
      mode="disable"
      onSuccess={onSuccess}
      onCancel={onCancel}
    />,
  );
  return { core, onSuccess, onCancel };
}

const pinField = () => screen.getByLabelText('6-digit PIN');
const turnOff = () => screen.getByRole('button', { name: 'Turn off' });

test('turns app lock off with the right PIN and goes back', async () => {
  const { core, onSuccess } = await setup(async () => ({ ok: true }));
  expect(
    screen.getByRole('header', { name: 'Turn off app lock' }),
  ).toBeOnTheScreen();

  await fireEvent.changeText(pinField(), '123456');
  await fireEvent.press(turnOff());

  expect(core.disableLock).toHaveBeenCalledWith('123456');
  expect(core.unlock).not.toHaveBeenCalled();
  expect(onSuccess).toHaveBeenCalledTimes(1);
});

test('clears the PIN and says it is incorrect after a wrong PIN', async () => {
  const { onSuccess } = await setup(async () => ({ ok: false, waitMs: 0 }));

  await fireEvent.changeText(pinField(), '000000');
  await fireEvent.press(turnOff());

  expect(onSuccess).not.toHaveBeenCalled();
  expect(pinField()).toHaveProp('value', '');
  expect(
    screen.getByText(
      'Could not turn off app lock. Check your PIN and try again.',
    ),
  ).toHaveProp('accessibilityLiveRegion', 'polite');
});

test('a PIN wiped by too many wrong tries turns nothing off and shows no PIN error', async () => {
  const { onSuccess } = await setup(async () => ({ ok: false, wiped: true }));

  await fireEvent.changeText(pinField(), '000000');
  await fireEvent.press(turnOff());

  expect(onSuccess).not.toHaveBeenCalled();
  expect(
    screen.queryByText(
      'Could not turn off app lock. Check your PIN and try again.',
    ),
  ).not.toBeOnTheScreen();
});

test('Cancel is ignored while the PIN check is still running', async () => {
  let finish!: (check: PinCheck) => void;
  const { onSuccess, onCancel } = await setup(
    () => new Promise<PinCheck>(resolve => (finish = resolve)),
  );

  await fireEvent.changeText(pinField(), '123456');
  await fireEvent.press(turnOff());
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
  expect(onCancel).not.toHaveBeenCalled();

  await act(async () => finish({ ok: true }));
  expect(onSuccess).toHaveBeenCalledTimes(1);
});

test('shows the throttle countdown and locks the field after too many wrong PINs', async () => {
  await setup(async () => {
    wait = 30_000;
    return { ok: false, waitMs: 30_000 };
  });

  await fireEvent.changeText(pinField(), '000000');
  await fireEvent.press(turnOff());

  expect(
    screen.getByText('Too many tries. Try again in 30s.'),
  ).toBeOnTheScreen();
  expect(pinField()).toHaveProp('editable', false);
});

test('shows a retryable error when turning app lock off fails', async () => {
  await setup(async () => {
    throw new Error('Keychain unavailable');
  });

  await fireEvent.changeText(pinField(), '123456');
  await fireEvent.press(turnOff());

  expect(
    screen.getByText('Something went wrong. Try again.'),
  ).toBeOnTheScreen();
  expect(turnOff()).toBeEnabled();
});

test('cancel goes back without turning app lock off', async () => {
  const { core, onCancel } = await setup(async () => ({ ok: true }));

  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));

  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(core.disableLock).not.toHaveBeenCalled();
});
