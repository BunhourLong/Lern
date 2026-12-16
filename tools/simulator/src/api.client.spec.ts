import { ApiClient } from './api.client';

const attempt = (provider: string, status: string) => ({
  id: '00000000-0000-4000-8000-000000000001',
  provider,
  status,
  livenessPrompt: provider === 'manual' ? { gesture: 'nod', digits: '0429' } : null,
  expiresAt: '2026-12-10T00:30:00.000Z',
  decisionReason: null,
  createdAt: '2026-12-10T00:00:00.000Z',
});
const answer = (body: object) => jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status: 201 }));

afterEach(() => jest.restoreAllMocks());

describe('ApiClient.verifyDriver', () => {
  it('starts a verification through the API', async () => {
    const fetch = answer(attempt('dev', 'approved'));
    await new ApiClient('http://api').verifyDriver('t');
    expect(fetch).toHaveBeenCalledWith('http://api/drivers/me/verification', expect.objectContaining({ method: 'POST' }));
  });

  it('fails, naming the fix, when the API is not auto-approving (KYC_PROVIDER=manual)', async () => {
    answer(attempt('manual', 'pending_capture'));
    await expect(new ApiClient('http://api').verifyDriver('t')).rejects.toThrow(/KYC_PROVIDER=dev/);
  });
});
