import type { VerificationMediaSlot } from '@lern/contracts';
import { getCameraAccess } from './camera-access.service';

const mockCamera = {
  getCameraPermissionsAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
  getMicrophonePermissionsAsync: jest.fn(),
  requestMicrophonePermissionsAsync: jest.fn(),
};
jest.mock('expo-camera', () => ({
  get Camera() {
    return mockCamera;
  },
}));

const granted = { granted: true, canAskAgain: true };
const denied = { granted: false, canAskAgain: true };
const blocked = { granted: false, canAskAgain: false };
const calls = () =>
  Object.entries(mockCamera)
    .flatMap(([name, fn]) =>
      fn.mock.invocationCallOrder.map(order => [order, name] as const),
    )
    .sort(([a], [b]) => a - b)
    .map(([, name]) => name);

beforeEach(() => {
  for (const fn of Object.values(mockCamera))
    fn.mockReset().mockResolvedValue(granted);
});

const answers = [
  ['granted', granted],
  ['denied', denied],
  ['blocked', blocked],
] as const;

it.each(answers)('reads a %s camera', async (expected, answer) => {
  mockCamera.requestCameraPermissionsAsync.mockResolvedValue(answer);
  await expect(getCameraAccess('national_id', 'request')).resolves.toBe(
    expected,
  );
  expect(calls()).toEqual(['requestCameraPermissionsAsync']);
});

it.each(answers)(
  'reads a %s microphone for the selfie',
  async (expected, answer) => {
    mockCamera.requestMicrophonePermissionsAsync.mockResolvedValue(answer);
    await expect(getCameraAccess('selfie_video', 'request')).resolves.toBe(
      expected,
    );
    expect(calls()).toEqual([
      'requestCameraPermissionsAsync',
      'requestMicrophonePermissionsAsync',
    ]);
  },
);

it.each([denied, blocked])(
  'leaves the microphone alone without the camera (%#)',
  async answer => {
    mockCamera.requestCameraPermissionsAsync.mockResolvedValue(answer);
    await getCameraAccess('selfie_video', 'request');
    expect(calls()).toEqual(['requestCameraPermissionsAsync']);
  },
);

it('only looks, never asks, on check', async () => {
  await expect(getCameraAccess('selfie_video', 'check')).resolves.toBe(
    'granted',
  );
  expect(calls()).toEqual([
    'getCameraPermissionsAsync',
    'getMicrophonePermissionsAsync',
  ]);
});

it('does not ask for the microphone for a photo', async () => {
  await getCameraAccess('driving_licence', 'check');
  expect(calls()).toEqual(['getCameraPermissionsAsync']);
});

it.each([
  ['requestCameraPermissionsAsync', 'national_id'],
  ['requestMicrophonePermissionsAsync', 'selfie_video'],
] as const)('reads a native error from %s as denied', async (name, slot) => {
  mockCamera[name].mockRejectedValue(new Error('native'));
  await expect(
    getCameraAccess(slot as VerificationMediaSlot, 'request'),
  ).resolves.toBe('denied');
});

it('sees a permission that was restored in Settings', async () => {
  mockCamera.getCameraPermissionsAsync.mockResolvedValueOnce(blocked);
  await expect(getCameraAccess('national_id', 'check')).resolves.toBe(
    'blocked',
  );
  await expect(getCameraAccess('national_id', 'check')).resolves.toBe(
    'granted',
  );
});
