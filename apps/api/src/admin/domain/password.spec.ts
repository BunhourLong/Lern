import * as crypto from 'node:crypto';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './password';

// Pass-through spy, so a test can count scrypt runs
jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof crypto>('node:crypto');
  return { ...actual, scrypt: jest.fn(actual.scrypt) };
});

const FORMAT = /^scrypt\$32768\$8\$1\$[\w-]{22}\$[\w-]{86}$/;

it('hashes to scrypt$32768$8$1$<salt>$<key> with a fresh salt each time, and verifies only the right password', async () => {
  const [a, b] = await Promise.all([hashPassword('correct horse'), hashPassword('correct horse')]);
  expect(a).toMatch(FORMAT);
  expect(a).not.toBe(b);
  expect(await verifyPassword('correct horse', a)).toBe(true);
  expect(await verifyPassword('correct horsf', a)).toBe(false);
  expect(await verifyPassword('', a)).toBe(false);
});

// One test per row: each runs two real scrypts, and all of them in one test blew its 5 s budget on a loaded machine
it.each<[string, (salt: string, key: string) => string[]]>([
  ['empty', () => ['']],
  ['garbage', () => ['garbage']],
  ['another scheme', (salt, key) => ['bcrypt', '32768', '8', '1', salt, key]],
  ['a weaker cost than the policy', (salt, key) => ['scrypt', '16384', '8', '1', salt, key]],
  ['another parallelism', (salt, key) => ['scrypt', '32768', '8', '2', salt, key]],
  ['a short key', (salt, key) => ['scrypt', '32768', '8', '1', salt, key.slice(0, 40)]],
  ['no key', (salt) => ['scrypt', '32768', '8', '1', salt]],
  ['an extra part', (salt, key) => ['scrypt', '32768', '8', '1', salt, key, 'extra']],
  ['an empty salt', (_, key) => ['scrypt', '32768', '8', '1', '', key]],
  ['a key that is not base64url', (salt, key) => ['scrypt', '32768', '8', '1', salt, `${key.slice(0, -1)}!`]],
])('returns false, without throwing, for a malformed hash: %s', async (_name, bad) => {
  const [, , , , salt, key] = (await hashPassword('pw')).split('$');
  jest.mocked(crypto.scrypt).mockClear();
  await expect(verifyPassword('pw', bad(salt, key).join('$'))).resolves.toBe(false);
  expect(crypto.scrypt).toHaveBeenCalledTimes(1); // a bad row costs the same scrypt work: timing tells nothing
});

it('ships a well-formed dummy hash that burns the same scrypt work and matches nothing', async () => {
  expect(DUMMY_PASSWORD_HASH).toMatch(FORMAT);
  expect(await verifyPassword('', DUMMY_PASSWORD_HASH)).toBe(false);
  expect(await verifyPassword('password', DUMMY_PASSWORD_HASH)).toBe(false);
});
