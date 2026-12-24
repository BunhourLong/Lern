import { randomUUID } from 'node:crypto';
import { deriveMediaGrantKey, type MediaGrantSubject, signMediaGrant, verifyMediaGrant } from './media-grant';
import { deriveMfaStateKey } from './mfa-state';

const key = deriveMediaGrantKey('a jwt secret long enough to be one');
const subject: MediaGrantSubject = { staffUserId: randomUUID(), sessionId: randomUUID(), attemptId: randomUUID(), slot: 'national_id' };
const grant = { mediaId: randomUUID(), expSec: 1_900_000_000 };
const signed = signMediaGrant(subject, grant, key);
const [mediaId, exp, sig] = signed.split('.');

it('round-trips the media id and expiry, and leaves judging the expiry to the caller', () => {
  expect(verifyMediaGrant(signed, subject, key)).toEqual(grant);
  const old = { mediaId: grant.mediaId, expSec: 1 };
  expect(verifyMediaGrant(signMediaGrant(subject, old, key), subject, key)).toEqual(old);
});

it.each([
  ['staff', { staffUserId: randomUUID() }],
  ['session', { sessionId: randomUUID() }],
  ['attempt', { attemptId: randomUUID() }],
  ['slot', { slot: 'selfie_video' as const }],
])('is refused for another %s', (_name, change) => {
  expect(verifyMediaGrant(signed, { ...subject, ...change }, key)).toBeNull();
});

it.each([
  ['media id', `${randomUUID()}.${exp}.${sig}`],
  ['expiry', `${mediaId}.${Number(exp) + 1}.${sig}`],
  ['zero-padded expiry', `${mediaId}.0${exp}.${sig}`],
  ['signature', `${mediaId}.${exp}.${sig.startsWith('A') ? 'B' : 'A'}${sig.slice(1)}`],
  ['shortened signature', `${mediaId}.${exp}.${sig.slice(1)}`],
  ['multibyte signature', `${mediaId}.${exp}.${'é'.repeat(sig.length)}`],
  ['extra part', `${signed}.x`],
  ['missing part', `${mediaId}.${exp}`],
  ['empty', ''],
  ['garbage', 'garbage'],
])('is refused with a changed %s', (_name, bad) => {
  expect(verifyMediaGrant(bad, subject, key)).toBeNull();
});

it.each([undefined, null, 7, {}, [signed], [signed, signed]])('takes %p without throwing', (bad) => {
  expect(verifyMediaGrant(bad, subject, key)).toBeNull();
});

it('uses its own key, derived from the secret', () => {
  expect(verifyMediaGrant(signed, subject, deriveMediaGrantKey('another jwt secret long enough'))).toBeNull();
  expect(key).toHaveLength(32);
  expect(key.equals(deriveMfaStateKey('a jwt secret long enough to be one'))).toBe(false);
});
