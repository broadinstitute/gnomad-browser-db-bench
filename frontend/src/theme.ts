/**
 * Shared visual vocabulary for the dashboard — colors, canonical arm ordering,
 * and number/byte formatters. Kept dependency-free (pure functions + constants)
 * so it is usable from both the React charts and the node selftest.
 */

/** Canonical arm order (matches benchmark/run.ts DEFAULT_ARMS, then axis-2/3). */
export const ARM_ORDER: string[] = [
  'es',
  'clickhouse',
  'duckdb',
  'postgres-json',
  'postgres-typed',
  'hail-gcs',
  'tiered-cds',
  'tiered-genebody',
  'gcs-cache-mem',
  'gcs-cache-file',
  'gcs-cache-lazy',
  // axis-2
  'prod',
  'rust-stack',
  // axis-3
  'wasm-gcs-cached',
  'wasm-gcs-duckdb',
];

export function armRank(arm: string): number {
  const i = ARM_ORDER.indexOf(arm);
  return i < 0 ? ARM_ORDER.length + arm.charCodeAt(0) : i;
}

export function sortArms<T extends { arm: string }>(rows: T[]): T[] {
  return rows.slice().sort((a, b) => armRank(a.arm) - armRank(b.arm));
}

/** ColorBrewer-ish categorical palette; `es` (the baseline) is a neutral grey. */
const ARM_COLORS: Record<string, string> = {
  es: '#6b7280', // baseline — deliberately neutral
  clickhouse: '#f59e0b',
  duckdb: '#fcd34d',
  'postgres-json': '#3b82f6',
  'postgres-typed': '#1d4ed8',
  'hail-gcs': '#10b981',
  'tiered-cds': '#8b5cf6',
  'tiered-genebody': '#a78bfa',
  'gcs-cache-mem': '#ef4444',
  'gcs-cache-file': '#f87171',
  'gcs-cache-lazy': '#fca5a5',
  prod: '#1f2937',
  'rust-stack': '#0ea5e9',
  'wasm-gcs-cached': '#ec4899',
  'wasm-gcs-duckdb': '#db2777',
};

export function armColor(arm: string): string {
  return ARM_COLORS[arm] ?? '#9ca3af';
}

/** Stacked-timing segment colors. */
export const SEGMENT_COLORS = {
  db: '#2563eb', // datastore query time — the thing under test
  deserialize: '#f59e0b', // JSON deserialize (the confound we isolate)
  remainder: '#d1d5db', // API route + network remainder
  networkRtt: '#10b981',
  wasmDecode: '#8b5cf6',
  wasmInit: '#cbd5e1', // one-time cost — greyed
};

export const COLORS = {
  ink: '#111827',
  subtle: '#6b7280',
  grid: '#e5e7eb',
  axis: '#9ca3af',
  panel: '#ffffff',
  pageBg: '#f9fafb',
  good: '#059669',
  bad: '#dc2626',
  warn: '#d97706',
  cacheable: '#2563eb',
  uncacheable: '#9ca3af',
};

export function fmtMs(v: number | null | undefined): string {
  if (v == null || Number.isNaN(v)) return '—';
  if (v < 1) return `${v.toFixed(2)} ms`;
  if (v < 100) return `${v.toFixed(1)} ms`;
  if (v < 1000) return `${Math.round(v)} ms`;
  // ≥ 1 s: render in seconds so axis tick labels stay narrow (e.g. "70 s"
  // instead of "70000 ms") and don't collide with the rotated axis title.
  if (v < 10000) return `${(v / 1000).toFixed(1)} s`;
  return `${Math.round(v / 1000)} s`;
}

export function fmtBytes(v: number | null | undefined): string {
  if (v == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let n = v;
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

export function fmtUsd(v: number | null | undefined): string {
  if (v == null) return '—';
  return `$${v.toLocaleString(undefined, { maximumFractionDigits: 0 })}/mo`;
}

export function fmtInt(v: number | null | undefined): string {
  if (v == null) return '—';
  return v.toLocaleString();
}

export function fmtSecs(v: number | null | undefined): string {
  if (v == null) return '—';
  if (v < 90) return `${v.toFixed(0)} s`;
  if (v < 5400) return `${(v / 60).toFixed(1)} min`;
  return `${(v / 3600).toFixed(1)} h`;
}
