import { expoCaptureFiles } from './capture-files.service';

// An in-memory disk behind the parts of expo-file-system the adapter uses
const mockDisk = new Map<string, string>();
const mockUpload = jest.fn();
jest.mock('expo-file-system', () => {
  const join = (...parts: unknown[]) =>
    parts.map(p => (typeof p === 'string' ? p : (p as { uri: string }).uri));
  class File {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(...parts).join('/');
    }
    get exists() {
      return mockDisk.has(this.uri);
    }
    get size() {
      return mockDisk.get(this.uri)?.length ?? 0;
    }
    textSync() {
      return mockDisk.get(this.uri);
    }
    writeSync(content: string) {
      mockDisk.set(this.uri, content);
    }
    delete() {
      if (!mockDisk.delete(this.uri)) throw new Error('path does not exist');
    }
    moveSync(to: File, options?: { overwrite?: boolean }) {
      if (mockDisk.has(to.uri) && !options?.overwrite)
        throw new Error('destination exists');
      mockDisk.set(to.uri, mockDisk.get(this.uri)!);
      mockDisk.delete(this.uri);
      this.uri = to.uri;
    }
    upload(url: string, options: unknown) {
      return mockUpload(this.uri, url, options);
    }
  }
  class Directory {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(...parts).join('/');
    }
    get exists() {
      return [...mockDisk.keys()].some(k => k.startsWith(`${this.uri}/`));
    }
    create() {}
    delete() {
      if (!this.exists) throw new Error('path does not exist');
      for (const k of [...mockDisk.keys()])
        if (k.startsWith(`${this.uri}/`)) mockDisk.delete(k);
    }
  }
  return {
    File,
    Directory,
    Paths: { cache: { uri: 'file:///cache' } },
    UploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
  };
});

beforeEach(() => {
  mockDisk.clear();
  mockUpload.mockReset();
});

it('keeps captures and the manifest in one folder of the app cache', () => {
  const files = expoCaptureFiles();
  mockDisk.set('file:///tmp/a.jpg', 'front');
  mockDisk.set('file:///tmp/b.jpg', 'second');

  expect(files.readManifest()).toBeUndefined();
  files.writeManifest('{"a":1}');
  files.keep('national_id', 'file:///tmp/a.jpg');
  expect([...mockDisk.keys()].sort()).toEqual([
    'file:///cache/kyc/manifest.json',
    'file:///cache/kyc/national_id',
    'file:///tmp/b.jpg',
  ]);
  expect(files.readManifest()).toBe('{"a":1}');
  expect(files.size('national_id')).toBe(5);
  expect(files.size('selfie_video')).toBe(0);

  files.keep('national_id', 'file:///tmp/b.jpg'); // a retake overwrites
  expect(files.size('national_id')).toBe(6);
  files.remove('national_id');
  expect(files.size('national_id')).toBe(0);
  expect(() => files.remove('national_id')).not.toThrow();
});

it('discards a camera file, and wipes the whole folder even when absent', () => {
  const files = expoCaptureFiles();
  mockDisk.set('file:///tmp/a.jpg', 'x');
  files.discard('file:///tmp/a.jpg');
  expect(mockDisk.size).toBe(0);
  expect(() => files.discard('file:///tmp/a.jpg')).not.toThrow();

  expect(() => files.wipe()).not.toThrow();
  files.writeManifest('{}');
  files.wipe();
  expect(mockDisk.size).toBe(0);
});

it("sweeps expo-camera's own folder, even when absent", () => {
  const files = expoCaptureFiles();
  expect(() => files.sweepCamera()).not.toThrow();
  files.writeManifest('{}');
  mockDisk.set('file:///cache/Camera/a.jpg', 'x');
  mockDisk.set('file:///cache/Camera/b.mov', 'y');
  files.sweepCamera();
  expect([...mockDisk.keys()]).toEqual(['file:///cache/kyc/manifest.json']);
});

it('uploads the raw bytes with PUT in a foreground session', async () => {
  mockUpload.mockResolvedValue({ status: 204, body: '', headers: {} });
  const { signal } = new AbortController();
  const headers = { authorization: 'Bearer t', 'content-type': 'image/jpeg' };

  await expect(
    expoCaptureFiles().upload('driving_licence', 'http://api.test/m', {
      method: 'PUT',
      headers,
      signal,
    }),
  ).resolves.toEqual({ status: 204, text: '' });

  // Not the iOS default 'background': that keeps a copy of the ID going after sign-out and process death
  expect(mockUpload).toHaveBeenCalledWith(
    'file:///cache/kyc/driving_licence',
    'http://api.test/m',
    {
      httpMethod: 'PUT',
      uploadType: 0,
      sessionType: 'foreground',
      headers,
      signal,
    },
  );
});
