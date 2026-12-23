import type { VerificationMediaSlot } from '@lern/contracts';
import { CameraView } from 'expo-camera';
import { type Ref, useImperativeHandle, useRef } from 'react';
import { Platform, type StyleProp, type ViewStyle } from 'react-native';
import type { Kyc } from '../services/kyc.service';

export type IdentityCameraHandle = {
  capture(): Promise<boolean>; // what addCapture returned
  stop(): void; // ends the selfie early
};

type Props = {
  slot: VerificationMediaSlot;
  attemptId: string;
  addCapture: Kyc['addCapture'];
  style?: StyleProp<ViewStyle>;
  onReady?: () => void;
  onError?: () => void; // the camera could not start
  onLicenceQr?: () => void; // a code was seen; its text stays in here
  ref?: Ref<IdentityCameraHandle>;
};

// The key: a new slot or attempt is a fresh camera, not ready and without a QR code
export function IdentityCamera(props: Props) {
  return <SlotCamera key={`${props.attemptId}:${props.slot}`} {...props} />;
}

// The only place that renders CameraView: lens, size, codec and scanning must match the slot
function SlotCamera({
  slot,
  attemptId,
  addCapture,
  style,
  onReady,
  onError,
  onLicenceQr,
  ref,
}: Props) {
  const camera = useRef<CameraView>(null);
  const ready = useRef(false);
  const busy = useRef(false);
  const licenceQr = useRef<string>(undefined);
  const video = slot === 'selfie_video';
  const licence = slot === 'driving_licence';

  useImperativeHandle(ref, () => ({
    async capture() {
      const view = camera.current;
      // Android never answers a shot taken before the camera is bound
      if (!ready.current || !view) throw new Error('CAMERA_NOT_READY');
      if (busy.current) throw new Error('CAMERA_BUSY');
      busy.current = true;
      try {
        const licenceQrText = licenceQr.current;
        const file = video
          ? await view.recordAsync({
              maxDuration: 20,
              maxFileSize: 14 * 1024 * 1024,
              codec: 'avc1',
            })
          : await view.takePictureAsync({ quality: 0.8, exif: false });
        if (!file?.uri) throw new Error('CAMERA_NO_RESULT');
        licenceQr.current = undefined;
        const movie = Platform.OS === 'ios' ? 'video/quicktime' : 'video/mp4';
        // Also after an unmount: addCapture is what deletes the file
        return addCapture(attemptId, slot, {
          uri: file.uri,
          type: video ? movie : 'image/jpeg',
          licenceQrText,
        });
      } finally {
        busy.current = false;
      }
    },
    stop() {
      if (video && busy.current) camera.current?.stopRecording();
    },
  }));

  return (
    <CameraView
      ref={camera}
      style={style}
      mode={video ? 'video' : 'picture'}
      facing={video ? 'front' : 'back'}
      {...(video
        ? { videoQuality: '720p', videoBitrate: 3_000_000, mute: false }
        : { pictureSize: '1920x1080' })}
      barcodeScannerSettings={licence ? { barcodeTypes: ['qr'] } : undefined}
      onBarcodeScanned={
        licence
          ? ({ data, raw }) => {
              // Android's `data` is a display value (a bookmark code becomes its URL); iOS sends no `raw`
              licenceQr.current = raw ?? data;
              onLicenceQr?.();
            }
          : undefined
      }
      onCameraReady={() => {
        ready.current = true;
        onReady?.();
      }}
      onMountError={() => onError?.()}
    />
  );
}
