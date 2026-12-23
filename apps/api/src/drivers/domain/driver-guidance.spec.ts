import { driverVerificationSchema, driverVerificationStatusSchema, type DriverGuidance } from '@lern/contracts';
import { driverGuidance, type GuidanceInput } from './driver-guidance';

const AT = '2026-12-25T08:00:00.001Z';
const say = (reason: DriverGuidance['reason'], nextStep: DriverGuidance['nextStep'], retryAt: string | null = null) => ({ reason, nextStep, retryAt });
type Attempt = NonNullable<GuidanceInput['attempt']>;
const attempt = (status: Attempt['status'], refusalReason: Attempt['refusalReason'] = null): Attempt => ({ status, refusalReason });

// A pending driver, by their latest attempt: [free to start, capped until AT]
const PENDING: [string, Attempt | null, DriverGuidance, DriverGuidance][] = [
  ['no attempt', null, say(null, 'start_check'), say(null, 'start_check')],
  ['open capture', attempt('pending_capture'), say(null, 'capture'), say(null, 'capture')],
  ['submitted', attempt('submitted'), say(null, 'wait_for_review'), say(null, 'wait_for_review')],
  ['refused with a code', attempt('rejected', 'selfie_unclear'), say('selfie_unclear', 'start_check'), say('selfie_unclear', 'retry_later', AT)],
  ['refused before codes', attempt('rejected'), say('other', 'start_check'), say('other', 'retry_later', AT)],
  ['expired', attempt('expired'), say('capture_expired', 'start_check'), say('capture_expired', 'retry_later', AT)],
  ['approved', attempt('approved'), say(null, 'start_check'), say(null, 'retry_later', AT)],
];

it.each(PENDING)('pending, %s', (_, latest, free, capped) => {
  expect(driverGuidance({ verification: 'pending', attempt: latest, retryAt: null })).toEqual(free);
  expect(driverGuidance({ verification: 'pending', attempt: latest, retryAt: AT })).toEqual(capped);
});

it('answers for a verified, suspended or banned driver whatever their attempts say', () => {
  const expected = {
    verified: say(null, 'none'),
    suspended: say('account_suspended', 'contact_support'),
    banned: say('account_banned', 'none'),
  };
  for (const verification of driverVerificationSchema.options.filter((v) => v !== 'pending')) {
    for (const latest of [null, ...driverVerificationStatusSchema.options.map((s) => attempt(s))]) {
      for (const retryAt of [null, AT]) {
        expect([verification, latest, driverGuidance({ verification, attempt: latest, retryAt })]).toEqual([verification, latest, expected[verification]]);
      }
    }
  }
});
