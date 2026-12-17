import { renderHook } from '@testing-library/react-native';
import { useRefocus } from './use-refocus';

async function setup(focused: boolean | undefined) {
  const onRefocus = jest.fn();
  const hook = await renderHook(
    ({ on }: { on: boolean | undefined }) => useRefocus(on, onRefocus),
    { initialProps: { on: focused } },
  );
  return { onRefocus, focus: (on: boolean) => hook.rerender({ on }) };
}

test.each([true, false, undefined])(
  'does not fire on mount with focused=%s',
  async focused => {
    const { onRefocus } = await setup(focused);
    expect(onRefocus).not.toHaveBeenCalled();
  },
);

test('fires once per false → true change and never on true → true', async () => {
  const { onRefocus, focus } = await setup(true);
  await focus(true);
  expect(onRefocus).not.toHaveBeenCalled();

  await focus(false);
  await focus(true);
  await focus(true);
  expect(onRefocus).toHaveBeenCalledTimes(1);

  await focus(false);
  await focus(true);
  expect(onRefocus).toHaveBeenCalledTimes(2);
});
