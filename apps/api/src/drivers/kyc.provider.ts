import type { KycProviderName, LivenessPrompt } from '@lern/contracts';

// How a new verification attempt starts. Abstract class rather than interface: Nest injects it by this token.
export abstract class KycProvider {
  abstract start(): { provider: KycProviderName; livenessPrompt: LivenessPrompt | null };
}
