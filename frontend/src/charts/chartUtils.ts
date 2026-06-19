/** Small shared helpers for the SVG figures (SSR-safe, no DOM access). */

export const MARGIN = { top: 24, right: 24, bottom: 64, left: 64 };

/** A log-friendly [min,max] domain padded to clean powers, guarding against ≤0. */
export function niceLogDomain(values: number[], padFactor = 1.4): [number, number] {
  const positive = values.filter((v) => v > 0 && Number.isFinite(v));
  if (positive.length === 0) return [1, 10];
  const lo = Math.min(...positive) / padFactor;
  const hi = Math.max(...positive) * padFactor;
  return [Math.max(lo, 0.01), hi];
}

export function niceLinearDomain(values: number[], padFactor = 1.1): [number, number] {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return [0, 1];
  const hi = Math.max(...finite) * padFactor;
  return [0, hi <= 0 ? 1 : hi];
}

/** Short label for an arm tick (drop redundant prefixes). */
export function shortArm(arm: string): string {
  return arm.replace('gcs-cache-', 'cache·').replace('tiered-', 'tier·').replace('wasm-gcs-', 'wasm·');
}
