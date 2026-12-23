import { AwsClient } from 'aws4fetch';
import { createHash } from 'node:crypto';
import type { Config } from '../shared/config/env';
import { VerificationMediaStore } from './verification-media.store';

type S3Config = Pick<Config, 'S3_ENDPOINT' | 'S3_REGION' | 'S3_BUCKET' | 'S3_ACCESS_KEY_ID' | 'S3_SECRET_ACCESS_KEY' | 'S3_FORCE_PATH_STYLE'>;

// A private S3-compatible bucket (R2, AWS S3), SigV4-signed. One call is one request: retries 0, redirects refused, and
// the caller's signal bounds it. Errors name the method and status only, never the key or the credentials.
export class S3VerificationMediaStore extends VerificationMediaStore {
  private readonly client: AwsClient;
  private readonly base: URL;

  // parseEnv guarantees every key when MEDIA_STORE_PROVIDER is s3
  constructor(config: S3Config) {
    super();
    this.client = new AwsClient({
      accessKeyId: config.S3_ACCESS_KEY_ID!,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY!,
      service: 's3',
      region: config.S3_REGION!,
      retries: 0,
    });
    this.base = new URL(config.S3_ENDPOINT!);
    if (config.S3_FORCE_PATH_STYLE) this.base.pathname = `${this.base.pathname.replace(/\/$/, '')}/${config.S3_BUCKET}/`;
    else this.base.hostname = `${config.S3_BUCKET}.${this.base.hostname}`;
  }

  // The payload hash is signed, so the bucket refuses bytes that changed on the way
  put(key: string, bytes: Buffer, contentType: string, signal: AbortSignal): Promise<void> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return this.send('PUT', key, signal, { body: new Uint8Array(bytes), headers: { 'content-type': contentType, 'x-amz-content-sha256': sha256 } });
  }

  async get(key: string, signal: AbortSignal): Promise<Buffer | undefined> {
    const res = await this.request('GET', key, signal);
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    await res.body?.cancel();
    if (res.status === 404) return undefined;
    throw new Error(`media store GET answered ${res.status}`);
  }

  delete(key: string, signal: AbortSignal): Promise<void> {
    return this.send('DELETE', key, signal);
  }

  private request(method: 'GET' | 'PUT' | 'DELETE', key: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
    return this.client.fetch(new URL(key, this.base).toString(), { ...init, method, signal, redirect: 'error' });
  }

  private async send(method: 'PUT' | 'DELETE', key: string, signal: AbortSignal, init?: RequestInit): Promise<void> {
    const res = await this.request(method, key, signal, init);
    await res.body?.cancel();
    // S3 answers a DELETE of a missing key with 204; other stores may say 404
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`media store ${method} answered ${res.status}`);
  }
}
