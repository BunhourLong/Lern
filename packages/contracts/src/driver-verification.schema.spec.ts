import { submitDriverVerificationSchema } from './driver-verification.schema';

const ok = (body: unknown) => submitDriverVerificationSchema.safeParse(body).success;

it('takes an empty body or the scanned licence QR text of 1 to 2048 characters', () => {
  expect(submitDriverVerificationSchema.parse({})).toEqual({});
  for (const licenceQrText of ['x', 'x'.repeat(2048), 'KHM-DL|0123456789|សុខ ដារា|https://example.test/x?a=1']) {
    expect(submitDriverVerificationSchema.parse({ licenceQrText })).toEqual({ licenceQrText });
  }
});

it('rejects an empty or oversize text, control characters, non-strings and unknown keys', () => {
  for (const licenceQrText of ['', 'x'.repeat(2049), 'a\u0000b', 'a\nb', 'a\tb', 'a\u007fb', 'a\u0085b', 5, null]) {
    expect([licenceQrText, ok({ licenceQrText })]).toEqual([licenceQrText, false]);
  }
  expect(ok({ mediaIds: [] })).toBe(false);
  expect(ok({ licenceQRText: 'x' })).toBe(false);
});
