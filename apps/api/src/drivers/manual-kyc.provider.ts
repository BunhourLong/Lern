import { type LivenessPrompt, livenessGestureSchema } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { KycProvider } from './kyc.provider';

// Staff later compare the driver's video against this prompt, so it must be unpredictable: CSPRNG, not Math.random
@Injectable()
export class ManualKycProvider extends KycProvider {
  start(): { provider: 'manual'; livenessPrompt: LivenessPrompt; status: 'pending_capture' } {
    const gestures = livenessGestureSchema.options;
    const gesture = gestures[randomInt(gestures.length)];
    const digits = Array.from({ length: 4 }, () => randomInt(10)).join('');
    return { provider: 'manual', livenessPrompt: { gesture, digits }, status: 'pending_capture' };
  }
}
