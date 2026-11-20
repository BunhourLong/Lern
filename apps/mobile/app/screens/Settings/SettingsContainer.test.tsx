import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { createLanguageStore } from '../../stores/language.store';
import { createSecurityStore } from '../../stores/security.store';
import SettingsContainer from './SettingsContainer';

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

const noStorage = { get: () => undefined, set: () => {}, remove: () => {} };

async function setup({
  override = null,
  enabled = false,
  rider = true,
  signOut = jest.fn(async () => undefined),
}: {
  override?: 'en' | 'km' | null;
  enabled?: boolean;
  rider?: boolean;
  signOut?: () => Promise<void>;
} = {}) {
  const language = createLanguageStore(noStorage, () => 'en-US');
  if (override) language.getState().setOverride(override);
  const security = createSecurityStore();
  security.getState().update({ enabled });
  const onEnroll = jest.fn();
  const onDisableLock = jest.fn();
  const onApply = jest.fn();
  await render(
    <SettingsContainer
      language={language}
      security={security}
      signOut={signOut}
      onApply={rider ? onApply : undefined}
      onEnroll={onEnroll}
      onDisableLock={onDisableLock}
    />,
  );
  return { language, security, signOut, onEnroll, onDisableLock, onApply };
}

// The buttons of the last Alert.alert call: Cancel and the destructive confirm
function alertButtons() {
  const [, , buttons] = jest.mocked(Alert.alert).mock.lastCall ?? [];
  return buttons ?? [];
}

beforeEach(() => jest.spyOn(Alert, 'alert'));
afterEach(() => jest.restoreAllMocks());

test('shows the phone setting as the checked language until another is chosen', async () => {
  await setup();
  expect(screen.getByRole('radio', { name: 'Phone setting' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'English' })).not.toBeChecked();
  expect(screen.getByRole('radio', { name: 'ខ្មែរ' })).not.toBeChecked();
});

test.each([
  { from: 'en', choice: 'Phone setting', override: null },
  { from: null, choice: 'English', override: 'en' },
  { from: null, choice: 'ខ្មែរ', override: 'km' },
] as const)(
  'chooses $choice through setOverride($override) and checks it',
  async ({ from, choice, override }) => {
    const { language } = await setup({ override: from });
    const setOverride = jest.spyOn(language.getState(), 'setOverride');

    await fireEvent.press(screen.getByRole('radio', { name: choice }));

    expect(setOverride).toHaveBeenCalledWith(override);
    expect(language.getState().override).toBe(override);
    expect(screen.getByRole('radio', { name: choice })).toBeChecked();
  },
);

test('the whole app-lock row is one switch with a 44 pt target', async () => {
  await setup();
  expect(screen.getByRole('switch', { name: 'App lock' })).toHaveStyle({
    minHeight: 44,
  });
  expect(screen.getByText('App lock')).toHaveStyle({ flexShrink: 1 });
});

test('a language label can shrink so Khmer wraps beside the check mark', async () => {
  await setup({ override: 'km' });
  expect(screen.getByText('ខ្មែរ')).toHaveStyle({ flexShrink: 1 });
});

test('turns app lock on by going to PIN setup, and the switch keeps the stored value', async () => {
  const { onEnroll, onDisableLock, security } = await setup({ enabled: false });
  const toggle = () => screen.getByRole('switch', { name: 'App lock' });
  expect(toggle()).not.toBeChecked();

  await fireEvent.press(toggle());

  expect(onEnroll).toHaveBeenCalledTimes(1);
  expect(onDisableLock).not.toHaveBeenCalled();
  expect(security.getState().enabled).toBe(false);
  expect(toggle()).not.toBeChecked();
});

test('turns app lock off by asking for the PIN, and never flips the store itself', async () => {
  const { onEnroll, onDisableLock, security } = await setup({ enabled: true });
  const toggle = () => screen.getByRole('switch', { name: 'App lock' });
  expect(toggle()).toBeChecked();

  await fireEvent.press(toggle());

  expect(onDisableLock).toHaveBeenCalledTimes(1);
  expect(onEnroll).not.toHaveBeenCalled();
  expect(security.getState().enabled).toBe(true);
  expect(toggle()).toBeChecked();
});

test('asks before signing out: Cancel does nothing, confirm signs out', async () => {
  const { signOut } = await setup();

  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  expect(Alert.alert).toHaveBeenCalledWith(
    'Sign out?',
    undefined,
    expect.any(Array),
  );
  expect(signOut).not.toHaveBeenCalled();

  const [, confirm] = alertButtons();
  expect(confirm).toMatchObject({ text: 'Sign out', style: 'destructive' });
  await act(async () => confirm.onPress?.());
  expect(signOut).toHaveBeenCalledTimes(1);
});

test('pressing Cancel in the sign-out alert never signs out', async () => {
  const { signOut } = await setup();

  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  const [cancel] = alertButtons();
  expect(cancel).toMatchObject({ style: 'cancel' });
  await act(async () => cancel.onPress?.());

  expect(signOut).not.toHaveBeenCalled();
});

test('a retried sign-out that succeeds clears the earlier error', async () => {
  const signOut = jest
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(undefined);
  await setup({ signOut });

  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  await act(async () => alertButtons()[1].onPress?.());
  expect(
    screen.getByText('Something went wrong. Try again.'),
  ).toBeOnTheScreen();

  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  await act(async () => alertButtons()[1].onPress?.());

  expect(signOut).toHaveBeenCalledTimes(2);
  expect(
    screen.queryByText('Something went wrong. Try again.'),
  ).not.toBeOnTheScreen();
});

test('keeps the sign-out button busy and ignores a second confirm while it runs', async () => {
  let finish!: () => void;
  const signOut = jest.fn(
    () => new Promise<void>(resolve => (finish = resolve)),
  );
  await setup({ signOut });

  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  const [, confirm] = alertButtons();
  await act(async () => {
    confirm.onPress?.();
    confirm.onPress?.();
  });

  const button = () => screen.getByRole('button', { name: 'Sign out' });
  expect(button()).toBeBusy();
  expect(button()).toBeDisabled();
  expect(signOut).toHaveBeenCalledTimes(1);

  await act(() => finish());
  expect(button()).toBeEnabled();
});

test('shows the error inline when sign-out is rejected', async () => {
  await setup({
    signOut: jest.fn(async () => Promise.reject(new Error('offline'))),
  });

  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  const [, confirm] = alertButtons();
  await act(async () => confirm.onPress?.());

  expect(screen.getByText('Something went wrong. Try again.')).toHaveProp(
    'accessibilityLiveRegion',
    'polite',
  );
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
});

test('shows Drive with Lern to riders only and opens the application', async () => {
  const { onApply } = await setup({ rider: true });
  await fireEvent.press(
    screen.getByRole('button', { name: 'Drive with Lern' }),
  );
  expect(onApply).toHaveBeenCalledTimes(1);
});

test('hides Drive with Lern from drivers', async () => {
  await setup({ rider: false });
  expect(screen.queryByRole('button', { name: 'Drive with Lern' })).toBeNull();
});
