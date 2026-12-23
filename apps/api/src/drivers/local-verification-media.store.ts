import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { requireLocalProvider } from '../shared/config/env';
import { VerificationMediaStore } from './verification-media.store';

// Development and test only (parseEnv refuses it elsewhere, and so does this constructor): captures in a private
// directory, readable by this user alone.
export class LocalVerificationMediaStore extends VerificationMediaStore {
  private readonly root: string;

  constructor(root: string) {
    super();
    requireLocalProvider();
    this.root = resolve(root);
  }

  async put(key: string, bytes: Buffer, _contentType: string, signal: AbortSignal): Promise<void> {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal });
  }

  async get(key: string, signal: AbortSignal): Promise<Buffer | undefined> {
    try {
      return await readFile(this.path(key), { signal });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  // Keys are server-generated; this refuses one that would still leave the root
  private path(key: string): string {
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error('media key escapes the store root');
    return path;
  }
}
