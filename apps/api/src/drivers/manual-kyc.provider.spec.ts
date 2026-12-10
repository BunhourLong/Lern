import { livenessGestureSchema, livenessPromptSchema } from '@lern/contracts';
import { ManualKycProvider } from './manual-kyc.provider';

it('starts a manual attempt waiting for capture, with a prompt the contract accepts, drawing every gesture and digit', () => {
  const kyc = new ManualKycProvider();
  const gestures = new Set<string>();
  const digits = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const { provider, livenessPrompt, status } = kyc.start();
    expect([provider, status]).toEqual(['manual', 'pending_capture']);
    const prompt = livenessPromptSchema.parse(livenessPrompt);
    gestures.add(prompt.gesture);
    for (const d of prompt.digits) digits.add(d);
  }
  // 1 000 draws miss a gesture with odds ~5·0.8^1000 and a digit ~10·0.9^4000: a gap means a broken draw
  expect([...gestures].sort()).toEqual([...livenessGestureSchema.options].sort());
  expect(digits.size).toBe(10);
});
