import { z } from 'zod';
import { refuseDriverVerificationSchema } from './admin-driver-verifications.schema';
import { driverProfileSchema } from './driver.schema';
import { driverVerificationAttemptSchema } from './driver-verification.schema';

const profile = { vehicleType: 'moto', plate: 'PP 1A-0001', verification: 'pending', availability: 'offline' };
const guidance = { reason: 'selfie_unclear', nextStep: 'retry_later', retryAt: '2026-12-24T08:00:00.001Z' };

// The schemas as released apps have them: they must keep parsing what a newer API sends
const releasedProfile = z.object({
  vehicleType: z.enum(['moto', 'remork', 'bajaj']),
  plate: z.string(),
  verification: z.enum(['pending', 'verified', 'suspended', 'banned']),
  availability: z.enum(['offline', 'available', 'reserved', 'on_trip']),
});
const releasedAttempt = z.object({
  id: z.uuid(),
  provider: z.enum(['manual', 'dev', 'didit']),
  status: z.enum(['pending_capture', 'submitted', 'approved', 'rejected', 'expired']),
  livenessPrompt: z.null(),
  expiresAt: z.iso.datetime(),
  decisionReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

it('keeps the guidance, and reads a profile from an API that sends none', () => {
  expect(driverProfileSchema.parse({ ...profile, guidance })).toEqual({ ...profile, guidance });
  expect(driverProfileSchema.parse(profile)).toEqual(profile);
});

it('leaves a released app able to read the new bodies', () => {
  expect(releasedProfile.parse({ ...profile, guidance })).toEqual(profile);
  const at = '2026-12-24T08:00:00.000Z';
  const attempt = { id: '123e4567-e89b-42d3-a456-426614174000', provider: 'manual', status: 'rejected', livenessPrompt: null, expiresAt: at, decisionReason: null, createdAt: at };
  expect(releasedAttempt.parse(attempt)).toEqual(attempt);
  expect(driverVerificationAttemptSchema.parse(attempt)).toEqual(attempt);
});

it('reads a reason or next step from a later API as other and contact_support', () => {
  const later = { reason: 'vehicle_unsafe', nextStep: 'book_inspection', retryAt: null };
  expect(driverProfileSchema.parse({ ...profile, guidance: later }).guidance).toEqual({ reason: 'other', nextStep: 'contact_support', retryAt: null });
});

it("takes the driver's reason on a refusal from a fixed list, other when an older admin tab sends none", () => {
  expect(refuseDriverVerificationSchema.parse({ reason: 'note' })).toEqual({ reason: 'note', refusalReason: 'other' });
  expect(refuseDriverVerificationSchema.parse({ reason: 'note', refusalReason: 'document_expired' })).toEqual({ reason: 'note', refusalReason: 'document_expired' });
  for (const refusalReason of ['face_mismatch', 'capture_expired', 'account_banned', '', null]) {
    expect([refusalReason, refuseDriverVerificationSchema.safeParse({ reason: 'note', refusalReason }).success]).toEqual([refusalReason, false]);
  }
});
