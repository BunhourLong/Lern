import type { VerificationMediaSlot } from '@lern/contracts';
import { Camera } from 'expo-camera';

// denied = not granted yet, the app can still ask; blocked = only the phone's Settings can change it
export type CameraAccess = 'granted' | 'denied' | 'blocked';

export async function getCameraAccess(
  slot: VerificationMediaSlot,
  mode: 'request' | 'check',
): Promise<CameraAccess> {
  try {
    let permission =
      mode === 'request'
        ? await Camera.requestCameraPermissionsAsync()
        : await Camera.getCameraPermissionsAsync();
    if (permission.granted && slot === 'selfie_video')
      permission =
        mode === 'request'
          ? await Camera.requestMicrophonePermissionsAsync()
          : await Camera.getMicrophonePermissionsAsync();
    if (permission.granted) return 'granted';
    return permission.canAskAgain ? 'denied' : 'blocked';
  } catch {
    return 'denied';
  }
}
