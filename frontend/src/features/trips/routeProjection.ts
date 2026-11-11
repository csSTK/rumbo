export type LngLat = [number, number];
export interface ProjectionBox {
  width: number;
  height: number;
  padding: number;
}

/**
 * Fits [lng, lat] points into a padded box as SVG coordinates (y down, north up). One uniform
 * scale for both axes (longitude shrunk by cos(mean latitude)) so the shape is not stretched;
 * the result is centred in the box. A single point or a zero-extent route lands in the centre.
 */
export function projectPoints(coords: LngLat[], { width, height, padding }: ProjectionBox): [number, number][] {
  if (coords.length === 0) return [];
  const meanLat = coords.reduce((s, c) => s + c[1], 0) / coords.length;
  const k = Math.cos((meanLat * Math.PI) / 180);
  const xs = coords.map((c) => c[0] * k);
  const ys = coords.map((c) => c[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const spanX = Math.max(...xs) - minX;
  const spanY = Math.max(...ys) - minY;
  const availW = width - 2 * padding;
  const availH = height - 2 * padding;
  const scale = Math.min(spanX > 0 ? availW / spanX : Infinity, spanY > 0 ? availH / spanY : Infinity);
  const s = Number.isFinite(scale) ? scale : 0;
  const offX = padding + (availW - spanX * s) / 2;
  const offY = padding + (availH - spanY * s) / 2;
  return coords.map((_, i) => [offX + (xs[i] - minX) * s, offY + (spanY - (ys[i] - minY)) * s]);
}
