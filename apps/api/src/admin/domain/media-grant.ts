import type { VerificationMediaSlot } from '@lern/contracts';
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

// A short link to one driver capture: `<mediaId>.<exp>.<hmac>`. The HMAC also covers who asked, from which session, and
// for which attempt and slot; the server takes those from the cookie and the route, so they aren't in the grant.
export type MediaGrantSubject = { staffUserId: string; sessionId: string; attemptId: string; slot: VerificationMediaSlot };
export type MediaGrant = { mediaId: string; expSec: number };

const GRANT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9]\d{0,11})\.([A-Za-z0-9_-]{43})$/;

// Its own key, derived from JWT_SECRET, so a grant can never pass as a JWT or an MFA state, or the reverse
export const deriveMediaGrantKey = (jwtSecret: string): Buffer =>
  Buffer.from(hkdfSync('sha256', jwtSecret, '', 'lern:verification-media-grant:v1', 32));

// Every field is a uuid, a slot name or digits, so `|` can't be smuggled into one
const mac = (s: MediaGrantSubject, mediaId: string, exp: string, key: Buffer) =>
  createHmac('sha256', key).update(`v1|${s.staffUserId}|${s.sessionId}|${s.attemptId}|${s.slot}|${mediaId}|${exp}`).digest('base64url');

export function signMediaGrant(subject: MediaGrantSubject, { mediaId, expSec }: MediaGrant, key: Buffer): string {
  return `${mediaId}.${expSec}.${mac(subject, mediaId, String(expSec), key)}`;
}

// null for anything forged, malformed or issued for another subject; never throws. It doesn't judge expiry: the caller
// compares expSec with the database clock.
export function verifyMediaGrant(grant: unknown, subject: MediaGrantSubject, key: Buffer): MediaGrant | null {
  const parts = typeof grant === 'string' ? GRANT.exec(grant) : null;
  if (!parts) return null;
  const [, mediaId, exp, sig] = parts;
  // Both are 43 ASCII characters here
  return timingSafeEqual(Buffer.from(sig), Buffer.from(mac(subject, mediaId, exp, key))) ? { mediaId, expSec: Number(exp) } : null;
}
