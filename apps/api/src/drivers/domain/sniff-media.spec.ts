import { sniffMedia } from './sniff-media';

const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
const ftyp = (brand: string) => bytes([0, 0, 0, 0x18], 'ftyp', brand, [0, 0, 0, 0], 'isommp41');

it.each([
  ['JPEG', bytes([0xff, 0xd8, 0xff, 0xdb], 'x'), 'image/jpeg'],
  ['PNG', bytes([0x89], 'PNG\r\n\x1a\n', 'IHDR'), 'image/png'],
  ['WebP', bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 '), 'image/webp'],
  ...['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V '].map((b) => [`MP4 brand ${b}`, ftyp(b), 'video/mp4']),
  ['QuickTime', ftyp('qt  '), 'video/quicktime'],
])('recognises %s', (_name, input, type) => {
  expect(sniffMedia(input as Buffer)).toBe(type);
});

it.each([
  ['empty', Buffer.alloc(0)],
  ['truncated JPEG', bytes([0xff, 0xd8])],
  ['RIFF that is not WebP (WAV)', bytes('RIFF', [1, 2, 3, 4], 'WAVEfmt ')],
  ['HEIC', ftyp('heic')],
  ['HEIF', ftyp('mif1')],
  ['AVIF', ftyp('avif')],
  ['3GP', ftyp('3gp4')],
  ['ftyp too short for a brand', bytes([0, 0, 0, 8], 'ftyp')],
  ['SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')],
  ['HTML', bytes('<!doctype html><p>hi')],
  ['PDF', bytes('%PDF-1.7\n')],
  ['GIF', bytes('GIF89a')],
  ['ELF executable', bytes([0x7f], 'ELF')],
  ['Windows executable', bytes('MZ', [0x90, 0])],
])('refuses %s', (_name, input) => {
  expect(sniffMedia(input)).toBeUndefined();
});
