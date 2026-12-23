import { AwsV4Signer } from 'aws4fetch';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { S3VerificationMediaStore } from './s3-verification-media.store';

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };

const KEY = 'verification/0b6f/national_id/5d1e';
const SECRET = 'fixture-secret-access-key';
let server: Server;
let seen: Seen[];
let answer: (res: ServerResponse) => void;
let store: S3VerificationMediaStore;
let endpoint: string;
const config = (overrides = {}) => ({
  S3_ENDPOINT: endpoint,
  S3_REGION: 'auto',
  S3_BUCKET: 'lern-verification',
  S3_ACCESS_KEY_ID: 'fixture-key-id',
  S3_SECRET_ACCESS_KEY: SECRET,
  S3_FORCE_PATH_STYLE: true,
  ...overrides,
});
const signal = () => AbortSignal.timeout(5000);

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      answer(res);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  answer = (res) => res.writeHead(200).end();
  store = new S3VerificationMediaStore(config());
});

// The signature the bucket would compute for what arrived, with the same secret and timestamp
async function expectedAuthorization(s: Seen): Promise<string> {
  const signed = await new AwsV4Signer({
    method: s.method,
    url: `${endpoint}${s.url}`,
    headers: { 'x-amz-content-sha256': s.headers['x-amz-content-sha256'] as string },
    accessKeyId: 'fixture-key-id',
    secretAccessKey: SECRET,
    service: 's3',
    region: 'auto',
    datetime: s.headers['x-amz-date'] as string,
  }).sign();
  return signed.headers.get('authorization')!;
}

it('PUTs the bytes path-style, signed with SigV4 over their sha256, in one request', async () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  await store.put(KEY, bytes, 'image/jpeg', signal());
  expect(seen).toHaveLength(1);
  const [put] = seen;
  expect([put.method, put.url, put.headers['content-type'], put.body]).toEqual(['PUT', `/lern-verification/${KEY}`, 'image/jpeg', bytes]);
  expect(put.headers['x-amz-content-sha256']).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(put.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=fixture-key-id\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  expect(put.headers.authorization).toBe(await expectedAuthorization(put));
});

it('DELETEs signed, and counts a missing object (204 or 404) as deleted', async () => {
  answer = (res) => res.writeHead(204).end();
  await store.delete(KEY, signal());
  answer = (res) => res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
  await store.delete(KEY, signal());
  expect(seen.map((s) => [s.method, s.url])).toEqual([['DELETE', `/lern-verification/${KEY}`], ['DELETE', `/lern-verification/${KEY}`]]);
  expect(seen[0].headers.authorization).toBe(await expectedAuthorization(seen[0]));
});

it('GETs the bytes, signed, and answers undefined for a missing object', async () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 9, 8, 7]);
  answer = (res) => res.writeHead(200).end(bytes);
  await expect(store.get(KEY, signal())).resolves.toEqual(bytes);
  answer = (res) => res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
  await expect(store.get(KEY, signal())).resolves.toBeUndefined();
  expect(seen.map((s) => [s.method, s.url])).toEqual([['GET', `/lern-verification/${KEY}`], ['GET', `/lern-verification/${KEY}`]]);
  expect(seen[0].headers.authorization).toBe(await expectedAuthorization(seen[0]));
});

it.each([
  ['PUT 403', 403, () => store.put(KEY, Buffer.from('x'), 'image/jpeg', signal())],
  ['PUT 404', 404, () => store.put(KEY, Buffer.from('x'), 'image/jpeg', signal())],
  ['PUT 500', 500, () => store.put(KEY, Buffer.from('x'), 'image/jpeg', signal())],
  ['DELETE 503', 503, () => store.delete(KEY, signal())],
  ['GET 403', 403, () => store.get(KEY, signal())],
  ['GET 500', 500, () => store.get(KEY, signal())],
])('throws on %s after exactly one request, naming neither the key nor the secret', async (_name, status, call) => {
  answer = (res) => res.writeHead(status).end();
  const err = (await call().catch((e: unknown) => e)) as Error;
  expect(err.message).toBe(`media store ${seen[0].method} answered ${status}`);
  expect(err.message).not.toMatch(new RegExp(`${KEY}|${SECRET}`));
  expect(seen).toHaveLength(1);
});

it('never follows a redirect', async () => {
  answer = (res) => res.writeHead(307, { location: `${endpoint}/elsewhere` }).end();
  await expect(store.put(KEY, Buffer.from('x'), 'image/jpeg', signal())).rejects.toThrow();
  expect(seen.map((s) => s.url)).toEqual([`/lern-verification/${KEY}`]);
});

it('gives up when its signal times out on a store that never answers', async () => {
  answer = () => undefined;
  await expect(store.put(KEY, Buffer.from('x'), 'image/jpeg', AbortSignal.timeout(100))).rejects.toMatchObject({ name: 'TimeoutError' });
  await expect(store.delete(KEY, AbortSignal.timeout(100))).rejects.toMatchObject({ name: 'TimeoutError' });
  await expect(store.get(KEY, AbortSignal.timeout(100))).rejects.toMatchObject({ name: 'TimeoutError' });
  // Headers then silence: the signal bounds the body too
  answer = (res) => res.writeHead(200, { 'content-length': '10' }).write('x');
  await expect(store.get(KEY, AbortSignal.timeout(100))).rejects.toMatchObject({ name: 'TimeoutError' });
});

it('addresses the bucket as a subdomain when path style is off', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
  try {
    await new S3VerificationMediaStore(config({ S3_ENDPOINT: 'https://account.r2.example', S3_FORCE_PATH_STYLE: false })).put(KEY, Buffer.from('x'), 'image/jpeg', signal());
    expect((fetch.mock.calls[0][0] as Request).url).toBe(`https://lern-verification.account.r2.example/${KEY}`);
  } finally {
    fetch.mockRestore();
  }
});
