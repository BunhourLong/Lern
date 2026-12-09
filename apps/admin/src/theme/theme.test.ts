import { expect, test } from 'vitest';
import css from './theme.css?raw';

// Custom properties declared in the first block that matches the selector
function tokens(selector: string): Map<string, string> {
  const start = css.indexOf(selector);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf('{', start + selector.length - 1) + 1);
  const block = body.slice(0, body.indexOf('}'));
  return new Map([...block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

const light = tokens(':root {');
const dark = tokens('@media (prefers-color-scheme: dark) {\n  :root {');

function luminance(hex: string): number {
  expect(hex).toMatch(/^#[0-9A-F]{6}$/i);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('dark mode redefines every light token and nothing else', () => {
  expect(light.size).toBeGreaterThan(0);
  expect([...dark.keys()].sort()).toEqual([...light.keys()].sort());
});

test('each token is declared once per scheme, so no later rule overrides the tested values', () => {
  for (const name of light.keys()) {
    expect(css.match(new RegExp(`${name}\\s*:`, 'g'))).toHaveLength(2);
  }
});

test('contrast helper matches WCAG for black on white', () => {
  expect(contrast('#000000', '#FFFFFF')).toBe(21);
});

const pairs = [
  ...['--text', '--text-muted', '--primary'].flatMap((fg) =>
    ['--background', '--surface'].map((bg) => [fg, bg, 4.5] as const),
  ),
  ['--on-primary', '--primary', 4.5],
  ['--border', '--background', 3],
  ['--border', '--surface', 3],
] as const;

test.each([
  ['light', light],
  ['dark', dark],
].flatMap(([scheme, colors]) => pairs.map(([fg, bg, min]) => ({ scheme, colors: colors as Map<string, string>, fg, bg, min }))))(
  '$scheme $fg on $bg reaches $min:1',
  ({ colors, fg, bg, min }) => {
    expect(contrast(colors.get(fg)!, colors.get(bg)!)).toBeGreaterThanOrEqual(min);
  },
);
