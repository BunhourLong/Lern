import type { Point } from '@lern/contracts';

// North up and one scale for both axes, centred in a square so the marks are the same size on every trip
export function tripMap({ pickup, dropoff, points }: { pickup: Point; dropoff: Point; points: Point[] }) {
  const places = [pickup, dropoff, ...points];
  const lats = places.map(({ lat }) => lat);
  const lngs = places.map(({ lng }) => lng);
  const [south, north, west, east] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  // A degree of longitude covers less ground than one of latitude
  const shrink = Math.cos((((south + north) / 2) * Math.PI) / 180);
  // All places on one spot have no size to scale
  const scale = 100 / (Math.max(north - south, (east - west) * shrink) || 1);
  const at = ({ lat, lng }: Point) => ({
    x: Number((60 + (lng - (west + east) / 2) * shrink * scale).toFixed(2)),
    y: Number((60 - (lat - (south + north) / 2) * scale).toFixed(2)),
  });
  // The first point twice: a single one then shows as a dot
  const line = [...points.slice(0, 1), ...points].map(at).map(({ x, y }, index) => `${index ? 'L' : 'M'} ${x} ${y}`);
  return { viewBox: '0 0 120 120', path: line.join(' '), pickup: at(pickup), dropoff: at(dropoff) };
}
