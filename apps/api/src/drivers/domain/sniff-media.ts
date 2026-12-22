// The type a capture's own bytes prove, or undefined. Never trust the declared Content-Type or a filename.
// HEIC, HEIF and AVIF also start with an ISO `ftyp` box, so video is recognised only by an allowlist of major brands.
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ']);
const at = (b: Buffer, offset: number, ascii: string) => b.subarray(offset, offset + ascii.length).toString('latin1') === ascii;

export function sniffMedia(b: Buffer): string | undefined {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(b, 0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (at(b, 0, 'RIFF') && at(b, 8, 'WEBP')) return 'image/webp';
  if (at(b, 4, 'ftyp') && b.length >= 12) {
    const brand = b.subarray(8, 12).toString('latin1');
    if (MP4_BRANDS.has(brand)) return 'video/mp4';
    if (brand === 'qt  ') return 'video/quicktime';
  }
  return undefined;
}
