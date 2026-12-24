import type { Point } from '@lern/contracts';

const round = (v: number) => Math.round(v * 1000) / 1000;
// A place to 3 decimals (~110 m), for those who no longer, or don't yet, need the exact one. Nothing else is kept.
export const roundPoint = (p: Point): Point => ({ lat: round(p.lat), lng: round(p.lng) });
