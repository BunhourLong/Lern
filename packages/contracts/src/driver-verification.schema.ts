import { z } from 'zod';

// Who runs an identity check: manual = staff review a selfie video against a random prompt; dev = local auto-approve;
// didit = the hosted KYC vendor (later milestones)
export const kycProviderSchema = z.enum(['manual', 'dev', 'didit']);
// Not `KycProvider`: the api's provider class takes that name
export type KycProviderName = z.infer<typeof kycProviderSchema>;

// pending_capture: waiting for the driver's capture until expiresAt; submitted: waiting for a decision (never expires)
export const driverVerificationStatusSchema = z.enum(['pending_capture', 'submitted', 'approved', 'rejected', 'expired']);
export type DriverVerificationStatus = z.infer<typeof driverVerificationStatusSchema>;

// What the driver does on camera: one gesture, and four digits read aloud. The app localizes the gesture.
export const livenessGestureSchema = z.enum(['turn_left', 'turn_right', 'blink', 'smile', 'nod']);
export type LivenessGesture = z.infer<typeof livenessGestureSchema>;
export const livenessPromptSchema = z.strictObject({ gesture: livenessGestureSchema, digits: z.string().regex(/^[0-9]{4}$/) });
export type LivenessPrompt = z.infer<typeof livenessPromptSchema>;

// Why staff refused an attempt: they pick one, and it is all the driver reads of the refusal (driver.schema.ts). There is
// deliberately no "face does not match": suspected fraud is `other`, so the answer doesn't coach an impostor.
export const verificationRefusalReasonSchema = z.enum([
  'national_id_unclear',
  'driving_licence_unclear',
  'document_expired',
  'document_not_accepted',
  'selfie_unclear',
  'selfie_prompt_missed',
  'other',
]);
export type VerificationRefusalReason = z.infer<typeof verificationRefusalReasonSchema>;

// The caller's attempt. Never the staff decision details or the scanned licence; times are ISO-8601 UTC in ms.
// decisionReason is always null (staff notes are private); the key stays for released apps.
export const driverVerificationAttemptSchema = z.object({
  id: z.uuid(),
  provider: kycProviderSchema,
  status: driverVerificationStatusSchema,
  livenessPrompt: livenessPromptSchema.nullable(),
  expiresAt: z.iso.datetime(),
  decisionReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type DriverVerificationAttempt = z.infer<typeof driverVerificationAttemptSchema>;

// What a driver uploads to an open attempt: PUT /drivers/me/verification/:id/media/:slot with the raw bytes. The server
// checks the bytes themselves, never only the declared Content-Type. A cap counts real bytes; MiB = 1024 * 1024.
export const verificationMediaSlotSchema = z.enum(['national_id', 'driving_licence', 'selfie_video']);
export type VerificationMediaSlot = z.infer<typeof verificationMediaSlotSchema>;
const MIB = 1024 * 1024;
const PHOTO = { types: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 5 * MIB } as const;
export const VERIFICATION_MEDIA_RULES: Record<VerificationMediaSlot, { types: readonly string[]; maxBytes: number }> = {
  national_id: PHOTO,
  driving_licence: PHOTO,
  selfie_video: { types: ['video/mp4', 'video/quicktime'], maxBytes: 15 * MIB },
};

// POST /drivers/me/verification/:id/submit. No media ids: the captures are the ones already bound to the attempt. The
// licence QR text is inert: kept for staff as scanned, never fetched and never shown back to the driver.
export const submitDriverVerificationSchema = z.strictObject({
  licenceQrText: z.string().min(1).max(2048).regex(/^\P{Cc}*$/u).optional(),
});
export type SubmitDriverVerification = z.infer<typeof submitDriverVerificationSchema>;
