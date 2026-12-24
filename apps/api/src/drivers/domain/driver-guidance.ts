import type {
  DriverGuidance,
  DriverGuidanceReason,
  DriverNextStep,
  DriverVerification,
  DriverVerificationStatus,
  VerificationRefusalReason,
} from '@lern/contracts';

export type GuidanceInput = {
  verification: DriverVerification;
  // The latest attempt, a capture past its window already reading expired
  attempt: { status: DriverVerificationStatus; refusalReason: VerificationRefusalReason | null } | null;
  // Set while the attempt cap holds
  retryAt: string | null;
};

// Why this driver can't work and what to do next. No default branches: a new state must fail typecheck here.
export function driverGuidance({ verification, attempt, retryAt }: GuidanceInput): DriverGuidance {
  const say = (reason: DriverGuidanceReason | null, nextStep: DriverNextStep): DriverGuidance => ({
    reason,
    nextStep,
    retryAt: nextStep === 'retry_later' ? retryAt : null,
  });
  const again = (reason: DriverGuidanceReason | null) => say(reason, retryAt ? 'retry_later' : 'start_check');
  switch (verification) {
    case 'verified':
      return say(null, 'none');
    case 'suspended':
      return say('account_suspended', 'contact_support');
    case 'banned':
      return say('account_banned', 'none');
    case 'pending':
      if (!attempt) return say(null, 'start_check');
      switch (attempt.status) {
        // An open attempt is what to do now, capped or not
        case 'pending_capture':
          return say(null, 'capture');
        case 'submitted':
          return say(null, 'wait_for_review');
        case 'rejected':
          return again(attempt.refusalReason ?? 'other');
        case 'expired':
          return again('capture_expired');
        case 'approved':
          return again(null);
      }
  }
}
