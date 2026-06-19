/**
 * gnomad-bench dashboard — data contract.
 *
 * This is the shape the SQLite→JSON exporter (`scripts/export-results.ts`)
 * produces and the dashboard consumes. It mirrors the Phase-5 SQLite schema
 * (`benchmark/schema.sql`) one-for-one for the raw columns, plus a few
 * exporter-computed enrichments (per-run overall percentiles, per-(run,query)
 * box statistics) that are derived ONLY from raw `requests` rows so the
 * dashboard never has to re-aggregate — and so "on-screen number == DB value"
 * is a property of the exporter's pure SQL/JS, unit-tested in `scripts/selftest.ts`.
 *
 * Keep field names stable: they are the cross-phase contract with Phase 5
 * (writer) and Phase 7 (axis-3 writer).
 */

export type Tier = 'axis1' | 'axis2' | 'client-wasm';
export type Scale = 'smoke' | 'subset' | 'full';
export type Width = 'full' | 'browser-minimal';
export type CacheMode = 'off' | 'on';
export type QueryClass = 'cacheable' | 'uncacheable';

/** One DoE cell — a row of `runs`, plus exporter-computed overall percentiles. */
export interface RunRow {
  id: string;
  suiteId: string;
  createdAt: string;
  tier: Tier;
  scale: Scale;
  arm: string;
  schemaWidth: Width;
  cacheMode: CacheMode;
  targetConcurrency: number;
  achievedConcurrency: number | null;
  throughputRps: number | null;
  wallSecs: number | null;
  nMeasured: number;
  nWarmupDiscarded: number;
  nErrors: number;

  // cold-cache protocol audit
  coldProtocolRan: boolean;
  coldMs: number | null;
  warmMedianMs: number | null;
  coldAssertPass: boolean | null;
  coldAssertRatio: number | null;

  // equivalence-oracle audit
  oracleRan: boolean;
  oraclePass: boolean | null;

  // axis-2 calibration
  bandwidthBytesPerMs: number | null;

  // provenance
  apiUrl: string | null;
  gitSha: string | null;
  status: string;
  notes: string | null;

  // exporter-computed: overall measured latency across ALL query types in this
  // run (raw `requests` where phase='measure' AND error=0). Drives saturation
  // curves, which need one latency per (arm, concurrency).
  overallP50Ms: number | null;
  overallP95Ms: number | null;
  overallP99Ms: number | null;
}

/**
 * Box statistics for one (run, query_type), computed by the exporter from the
 * raw measured requests — real quantiles, not a synthesized box. `query_class`
 * carries the cacheable/uncacheable split the gcs-cache arm needs.
 */
export interface LatencyBox {
  runId: string;
  queryType: string;
  queryClass: QueryClass;
  n: number;

  // wall-clock latency quantiles (ms)
  min: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  p99: number;
  max: number;

  // split-timing medians (ms) for the DB-vs-decode stacked bars
  dbP50: number | null;
  deserializeP50: number | null;

  // axis-2 transfer-subtracted server time median (ms); null for axis-1
  adjustedP50: number | null;

  meanPayloadBytes: number | null;

  // axis-3 (client-wasm) medians; null for server arms (Phase 7 populates these)
  rttCountP50: number | null;
  networkRttP50: number | null;
  wasmDecodeP50: number | null;
  wasmInitP50: number | null;
}

/** One row of `arm_footprints` — the disk/cost table source (Phase 4 writes). */
export interface Footprint {
  arm: string;
  scale: Scale;
  schemaWidth: Width;
  measuredAt: string | null;
  isEstimate: boolean;
  diskBytes: number | null;
  ramBytes: number | null;
  ingestSecs: number | null;
  nVariants: number | null;
  cacheBlobCount: number | null;
  vmType: string | null;
  monthlyCostUsd: number | null;
  notes: string | null;
}

export interface BenchmarkData {
  exportedAt: string;
  dbPath: string;
  schemaSha?: string;
  runs: RunRow[];
  latency: LatencyBox[];
  footprints: Footprint[];
}
