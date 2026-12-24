import type { VerificationMediaSlot } from '@lern/contracts';
import { Directory, File, Paths, UploadType } from 'expo-file-system';

export type CaptureUpload = {
  method: 'PUT';
  headers: Record<string, string>;
  signal: AbortSignal;
};

// The identity captures on this phone: one private folder, one fixed name per slot, plus the manifest
export type CaptureFiles = {
  readManifest(): string | undefined;
  writeManifest(json: string): void;
  keep(slot: VerificationMediaSlot, uri: string): void; // moves the camera's file in
  size(slot: VerificationMediaSlot): number; // 0 = missing
  remove(slot: VerificationMediaSlot): void;
  discard(uri: string): void; // a camera file that was not kept
  wipe(): void;
  sweepCamera(): void;
  upload(
    slot: VerificationMediaSlot,
    url: string,
    init: CaptureUpload,
  ): Promise<{ status: number; text: string }>;
};

// The only file that imports expo-file-system. The cache is private to the app and never backed up.
export function expoCaptureFiles(): CaptureFiles {
  const folder = () => new Directory(Paths.cache, 'kyc');
  const file = (name: string) => new File(Paths.cache, 'kyc', name);
  const ensureFolder = () =>
    folder().create({ intermediates: true, idempotent: true });
  const drop = (target: File | Directory) => {
    if (target.exists) target.delete();
  };
  return {
    readManifest: () => {
      const manifest = file('manifest.json');
      return manifest.exists ? manifest.textSync() : undefined;
    },
    writeManifest: json => {
      ensureFolder();
      file('manifest.json').writeSync(json);
    },
    keep: (slot, uri) => {
      ensureFolder();
      new File(uri).moveSync(file(slot), { overwrite: true });
    },
    size: slot => (file(slot).exists ? file(slot).size : 0),
    remove: slot => drop(file(slot)),
    discard: uri => drop(new File(uri)),
    wipe: () => drop(folder()),
    // Where expo-camera writes every photo and video, on both platforms
    sweepCamera: () => drop(new Directory(Paths.cache, 'Camera')),
    async upload(slot, url, { method, headers, signal }) {
      const { status, body } = await file(slot).upload(url, {
        httpMethod: method,
        uploadType: UploadType.BINARY_CONTENT,
        // Not the iOS default 'background': that keeps a copy of the ID going after sign-out and process death
        sessionType: 'foreground',
        headers,
        signal,
      });
      return { status, text: body };
    },
  };
}
