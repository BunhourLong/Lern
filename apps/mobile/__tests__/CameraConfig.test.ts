import { readFileSync } from 'fs';
import { join } from 'path';

const read = (file: string) =>
  readFileSync(join(__dirname, '..', file), 'utf8');

test.each(['NSCameraUsageDescription', 'NSMicrophoneUsageDescription'])(
  'tells iOS users why in %s',
  key => {
    expect(read('ios/Lern/Info.plist')).toMatch(
      new RegExp(`<key>${key}</key>\\s*<string>[^<]{20,}</string>`),
    );
  },
);

test('asks iOS for no photo library access', () => {
  expect(read('ios/Lern/Info.plist')).not.toContain('NSPhotoLibrary');
});

test('asks Android for the microphone, and no storage access', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  expect(manifest).toContain(
    '<uses-permission android:name="android.permission.RECORD_AUDIO" />',
  );
  expect(manifest).not.toMatch(/READ_MEDIA|READ_EXTERNAL_STORAGE/);
});

test.each(['camera', 'camera.autofocus', 'microphone'])(
  'keeps the app visible to Android devices without %s',
  feature => {
    expect(read('android/app/src/main/AndroidManifest.xml')).toMatch(
      new RegExp(
        `<uses-feature\\s+android:name="android\\.hardware\\.${feature}"\\s+android:required="false"\\s*/>`,
      ),
    );
  },
);
