import type { VerificationMediaSlot } from '@lern/contracts';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { createRef } from 'react';
import { Platform } from 'react-native';
import { IdentityCamera, type IdentityCameraHandle } from './IdentityCamera';

const mockNative = {
  takePictureAsync: jest.fn(),
  recordAsync: jest.fn(),
  stopRecording: jest.fn(),
};
jest.mock('expo-camera', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    CameraView: ({ ref, ...props }: { ref: unknown }) => {
      React.useImperativeHandle(ref, () => mockNative, []);
      return React.createElement(View, { testID: 'camera', ...props });
    },
  };
});

beforeEach(() => {
  mockNative.takePictureAsync
    .mockReset()
    .mockResolvedValue({ uri: 'file:///cache/Camera/a.jpg' });
  mockNative.recordAsync
    .mockReset()
    .mockResolvedValue({ uri: 'file:///cache/Camera/a.mov' });
  mockNative.stopRecording.mockReset();
});
afterEach(() => jest.restoreAllMocks());

function deferred() {
  let resolve!: (value?: { uri?: string }) => void;
  const promise = new Promise<{ uri?: string } | undefined>(r => (resolve = r));
  return { promise, resolve };
}

const camera = () => screen.getByTestId('camera');
const ready = () => fireEvent(camera(), 'cameraReady');
const scan = (data: string) => fireEvent(camera(), 'barcodeScanned', { data });

async function mount(slot: VerificationMediaSlot) {
  const ref = createRef<IdentityCameraHandle>();
  const addCapture = jest.fn((..._: unknown[]) => true);
  const events = {
    onReady: jest.fn(),
    onError: jest.fn(),
    onLicenceQr: jest.fn(),
  };
  const view = (next: VerificationMediaSlot, attemptId = 'attempt-1') => (
    <IdentityCamera
      ref={ref}
      slot={next}
      attemptId={attemptId}
      addCapture={addCapture}
      {...events}
    />
  );
  const utils = await render(view(slot));
  const capture = () => ref.current!.capture();
  return { ...utils, ref, addCapture, events, view, capture };
}

it.each(['national_id', 'driving_licence'] as const)(
  'takes the %s photo with the back camera and hands it over',
  async slot => {
    const { capture, addCapture } = await mount(slot);
    expect(camera().props).toMatchObject({
      mode: 'picture',
      facing: 'back',
      pictureSize: '1920x1080',
    });
    await ready();

    await expect(capture()).resolves.toBe(true);

    expect(mockNative.takePictureAsync.mock.calls).toEqual([
      [{ quality: 0.8, exif: false }],
    ]);
    expect(mockNative.recordAsync).not.toHaveBeenCalled();
    expect(addCapture.mock.calls).toEqual([
      [
        'attempt-1',
        slot,
        { uri: 'file:///cache/Camera/a.jpg', type: 'image/jpeg' },
      ],
    ]);
  },
);

it.each([
  ['ios', 'video/quicktime'],
  ['android', 'video/mp4'],
] as const)(
  'records the selfie with the front camera on %s',
  async (os, type) => {
    jest.replaceProperty(Platform, 'OS', os);
    const { capture, addCapture } = await mount('selfie_video');
    expect(camera().props).toMatchObject({
      mode: 'video',
      facing: 'front',
      videoQuality: '720p',
      videoBitrate: 3_000_000,
      mute: false,
    });
    await ready();

    await expect(capture()).resolves.toBe(true);

    expect(mockNative.recordAsync.mock.calls).toEqual([
      [{ maxDuration: 20, maxFileSize: 14 * 1024 * 1024, codec: 'avc1' }],
    ]);
    expect(mockNative.takePictureAsync).not.toHaveBeenCalled();
    expect(addCapture.mock.calls).toEqual([
      [
        'attempt-1',
        'selfie_video',
        { uri: 'file:///cache/Camera/a.mov', type },
      ],
    ]);
  },
);

it('scans a QR code only on the licence', async () => {
  const { rerender, view } = await mount('driving_licence');
  expect(camera().props.barcodeScannerSettings).toEqual({
    barcodeTypes: ['qr'],
  });
  expect(camera().props.onBarcodeScanned).toBeDefined();
  for (const slot of ['national_id', 'selfie_video'] as const) {
    await rerender(view(slot));
    expect(camera().props.onBarcodeScanned).toBeUndefined();
    expect(camera().props.barcodeScannerSettings).toBeUndefined();
  }
});

it('hands over the last QR text seen before the shot, once', async () => {
  const { capture, addCapture, events } = await mount('driving_licence');
  await ready();
  await scan('first');
  await scan('second');
  expect(events.onLicenceQr.mock.calls).toEqual([[], []]);
  const shot = deferred();
  mockNative.takePictureAsync.mockReturnValueOnce(shot.promise);

  const first = capture();
  await scan('during the shot');
  shot.resolve({ uri: 'file:///cache/Camera/a.jpg' });
  await first;
  await capture();

  expect(addCapture.mock.calls.map(call => call[2])).toEqual([
    expect.objectContaining({ licenceQrText: 'second' }),
    expect.objectContaining({ licenceQrText: undefined }),
  ]);
});

it('gives no QR text when no code was seen', async () => {
  const { capture, addCapture } = await mount('driving_licence');
  await ready();
  await capture();
  expect(addCapture.mock.calls[0][2]).toEqual({
    uri: 'file:///cache/Camera/a.jpg',
    type: 'image/jpeg',
  });
});

// ML Kit's `data` is a display value (a MEBKM bookmark comes back as its URL); iOS sends no `raw`
it.each([
  [{ data: 'https://a.example', raw: 'MEBKM:URL:x;;' }, 'MEBKM:URL:x;;'],
  [{ data: 'only data' }, 'only data'],
])(
  'hands over the raw QR text where there is one (%#)',
  async (event, text) => {
    const { capture, addCapture } = await mount('driving_licence');
    await ready();
    await fireEvent(camera(), 'barcodeScanned', event);
    await capture();
    expect(addCapture.mock.calls[0][2]).toMatchObject({ licenceQrText: text });
  },
);

it('keeps the QR text for the retry of a failed shot', async () => {
  const { capture, addCapture } = await mount('driving_licence');
  await ready();
  await scan('code');
  mockNative.takePictureAsync.mockRejectedValueOnce(new Error('native'));
  await expect(capture()).rejects.toThrow('native');
  await capture();
  expect(addCapture.mock.calls[0][2]).toMatchObject({ licenceQrText: 'code' });
});

it('drops the QR text when the attempt changes', async () => {
  const { capture, addCapture, rerender, view } =
    await mount('driving_licence');
  await ready();
  await scan('old attempt');
  await rerender(view('driving_licence', 'attempt-2'));
  await ready();
  await capture();
  expect(addCapture.mock.calls[0][0]).toBe('attempt-2');
  expect(addCapture.mock.calls[0][2]).toMatchObject({
    licenceQrText: undefined,
  });
});

it('refuses a capture before the camera is ready', async () => {
  const { capture, addCapture, events } = await mount('national_id');
  await expect(capture()).rejects.toThrow('CAMERA_NOT_READY');
  expect(mockNative.takePictureAsync).not.toHaveBeenCalled();
  expect(addCapture).not.toHaveBeenCalled();
  expect(events.onReady).not.toHaveBeenCalled();
  await ready();
  expect(events.onReady).toHaveBeenCalledTimes(1);
  await expect(capture()).resolves.toBe(true);
});

it('reports a camera that could not start', async () => {
  const { events, capture } = await mount('national_id');
  await fireEvent(camera(), 'mountError', { message: 'in use' });
  expect(events.onError.mock.calls).toEqual([[]]);
  await expect(capture()).rejects.toThrow('CAMERA_NOT_READY');
});

it.each(['national_id', 'selfie_video'] as const)(
  'runs one %s capture at a time',
  async slot => {
    const native =
      slot === 'selfie_video'
        ? mockNative.recordAsync
        : mockNative.takePictureAsync;
    const shot = deferred();
    native.mockReturnValueOnce(shot.promise);
    const { capture, addCapture } = await mount(slot);
    await ready();

    const first = capture();
    await expect(capture()).rejects.toThrow('CAMERA_BUSY');
    expect(native).toHaveBeenCalledTimes(1);
    shot.resolve({ uri: 'file:///cache/Camera/a' });
    await expect(first).resolves.toBe(true);
    await expect(capture()).resolves.toBe(true);
    expect(addCapture).toHaveBeenCalledTimes(2);
  },
);

it.each([
  ['a native error', () => Promise.reject(new Error('native'))],
  ['no result', () => Promise.resolve(undefined)],
  ['no uri', () => Promise.resolve({})],
])('rejects on %s, and works again', async (_, failure) => {
  mockNative.takePictureAsync.mockImplementationOnce(failure);
  const { capture, addCapture } = await mount('national_id');
  await ready();
  await expect(capture()).rejects.toThrow();
  expect(addCapture).not.toHaveBeenCalled();
  await expect(capture()).resolves.toBe(true);
});

it('passes on what addCapture answers or throws, and works again', async () => {
  const { capture, addCapture } = await mount('national_id');
  await ready();
  addCapture.mockReturnValueOnce(false);
  await expect(capture()).resolves.toBe(false);
  addCapture.mockImplementationOnce(() => {
    throw new Error('disk full');
  });
  await expect(capture()).rejects.toThrow('disk full');
  await expect(capture()).resolves.toBe(true);
});

it('keeps the attempt id the capture started with', async () => {
  const shot = deferred();
  mockNative.takePictureAsync.mockReturnValueOnce(shot.promise);
  const { capture, addCapture, rerender, view } = await mount('national_id');
  await ready();

  const first = capture();
  await rerender(view('national_id', 'attempt-2'));
  shot.resolve({ uri: 'file:///cache/Camera/a.jpg' });
  await first;
  expect(addCapture.mock.calls[0][0]).toBe('attempt-1');

  await ready(); // a new attempt is a fresh camera
  await capture();
  expect(addCapture.mock.calls[1][0]).toBe('attempt-2');
});

it('hands over a selfie that finishes after the camera is gone', async () => {
  const shot = deferred();
  mockNative.recordAsync.mockReturnValueOnce(shot.promise);
  const { capture, addCapture, unmount } = await mount('selfie_video');
  await ready();

  const first = capture();
  await unmount();
  shot.resolve({ uri: 'file:///cache/Camera/a.mov' });

  await expect(first).resolves.toBe(true);
  expect(addCapture).toHaveBeenCalledTimes(1);
});

it('starts a fresh camera for a new slot', async () => {
  const { capture, addCapture, rerender, view } = await mount(
    'driving_licence',
  );
  await ready();
  await scan('code');

  await rerender(view('national_id'));
  await expect(capture()).rejects.toThrow('CAMERA_NOT_READY');
  await rerender(view('driving_licence'));
  await ready();
  await capture();

  expect(addCapture.mock.calls[0][2]).toMatchObject({
    licenceQrText: undefined,
  });
});

it('stops a running selfie early, and nothing else', async () => {
  const shot = deferred();
  mockNative.recordAsync.mockReturnValueOnce(shot.promise);
  const { ref, capture } = await mount('selfie_video');
  await ready();
  ref.current!.stop();
  expect(mockNative.stopRecording).not.toHaveBeenCalled();

  const first = capture();
  ref.current!.stop();
  expect(mockNative.stopRecording).toHaveBeenCalledTimes(1);
  shot.resolve({ uri: 'file:///cache/Camera/a.mov' });
  await first;
  ref.current!.stop();
  expect(mockNative.stopRecording).toHaveBeenCalledTimes(1);
});

it('has nothing to stop during a photo', async () => {
  const shot = deferred();
  mockNative.takePictureAsync.mockReturnValueOnce(shot.promise);
  const { ref, capture } = await mount('national_id');
  await ready();
  const first = capture();
  ref.current!.stop();
  expect(mockNative.stopRecording).not.toHaveBeenCalled();
  shot.resolve({ uri: 'file:///cache/Camera/a.jpg' });
  await first;
});
