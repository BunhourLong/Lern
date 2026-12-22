import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LocalVerificationMediaStore } from './local-verification-media.store';

let root: string;
let store: LocalVerificationMediaStore;
const signal = () => AbortSignal.timeout(5000);
const key = 'verification/3f1c/national_id/9b2e';

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'lern-local-store-')), 'media');
  store = new LocalVerificationMediaStore(root);
});
afterEach(() => rmSync(dirname(root), { recursive: true, force: true }));

it('writes a private file (0600) under private directories (0700), never over an existing one', async () => {
  await store.put(key, Buffer.from('jpeg'), 'image/jpeg', signal());
  const path = join(root, key);
  expect(readFileSync(path, 'latin1')).toBe('jpeg');
  expect(statSync(path).mode & 0o777).toBe(0o600);
  for (const dir of [root, dirname(path)]) expect(statSync(dir).mode & 0o777).toBe(0o700);
  await expect(store.put(key, Buffer.from('other'), 'image/jpeg', signal())).rejects.toThrow(/EEXIST/);
  expect(readFileSync(path, 'latin1')).toBe('jpeg');
});

it('deletes, and counts a missing object as deleted', async () => {
  await store.put(key, Buffer.from('jpeg'), 'image/jpeg', signal());
  await store.delete(key);
  expect(existsSync(join(root, key))).toBe(false);
  await expect(store.delete(key)).resolves.toBeUndefined();
});

it.each(['../outside', 'verification/../../outside', '/etc/passwd', ''])('refuses the key %p that leaves its root', async (bad) => {
  await expect(store.put(bad, Buffer.from('x'), 'image/jpeg', signal())).rejects.toThrow(/escapes/);
  await expect(store.delete(bad)).rejects.toThrow(/escapes/);
});

it('refuses to start outside development and test', () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    expect(() => new LocalVerificationMediaStore(root)).toThrow(/NODE_ENV/);
  } finally {
    process.env.NODE_ENV = before;
  }
});
