/**
 * Pure, side-effect-free selectors that turn the exported {@link BenchmarkData}
 * into chart-ready series. This is the "no transform bug" surface — every number
 * a chart draws comes from here, and `scripts/selftest.ts` asserts these outputs
 * equal direct SQLite queries (on-screen == DB).
 *
 * Rule: selectors do NOT recompute percentiles. They read the exporter's
 * pre-computed box quantiles verbatim. The only arithmetic here is decomposing a
 * latency into stacked segments (db / deserialize / remainder), which is the one
 * derived quantity, and it is explicitly unit-tested.
 */
import type {
  BenchmarkData,
  Footprint,
  LatencyBox,
  RunRow,
} from './types.ts';

export interface CellFilter {
  scale?: string;
  schemaWidth?: string;
  cacheMode?: string;
  tier?: string;
  targetConcurrency?: number;
  arms?: string[];
}

export function isGcsCacheArm(arm: string): boolean {
  return arm.startsWith('gcs-cache');
}

/** Filter runs by any subset of DoE axes. */
export function filterRuns(data: BenchmarkData, f: CellFilter): RunRow[] {
  return data.runs.filter((r) => {
    if (f.scale && r.scale !== f.scale) return false;
    if (f.schemaWidth && r.schemaWidth !== f.schemaWidth) return false;
    if (f.cacheMode && r.cacheMode !== f.cacheMode) return false;
    if (f.tier && r.tier !== f.tier) return false;
    if (f.targetConcurrency != null && r.targetConcurrency !== f.targetConcurrency) return false;
    if (f.arms && !f.arms.includes(r.arm)) return false;
    return true;
  });
}

const boxByRun = (data: BenchmarkData): Map<string, LatencyBox[]> => {
  const m = new Map<string, LatencyBox[]>();
  for (const b of data.latency) {
    const arr = m.get(b.runId);
    if (arr) arr.push(b);
    else m.set(b.runId, [b]);
  }
  return m;
};

export interface ArmBox {
  arm: string;
  runId: string;
  queryType: string;
  queryClass: string;
  box: LatencyBox;
}

/**
 * Latency-distribution boxes for one DoE cell, one query type, one box per arm.
 * Used by the box-plot figure. Arms with no matching box are omitted (not zero).
 */
export function latencyDistribution(
  data: BenchmarkData,
  f: CellFilter,
  queryType: string,
): ArmBox[] {
  const runs = filterRuns(data, f);
  const byRun = boxByRun(data);
  const out: ArmBox[] = [];
  for (const r of runs) {
    const box = (byRun.get(r.id) ?? []).find((b) => b.queryType === queryType);
    if (box) out.push({ arm: r.arm, runId: r.id, queryType, queryClass: box.queryClass, box });
  }
  return out;
}

export interface TimingSegments {
  arm: string;
  runId: string;
  /** Server-Timing db median (ms). */
  db: number;
  /** Server-Timing deserialize median (ms). */
  deserialize: number;
  /** Wall p50 minus (db + deserialize), clamped at 0 — network/API-route remainder. */
  remainder: number;
  /** Wall p50 (ms) — the total the segments sum to. */
  total: number;
}

/**
 * Decompose each arm's wall latency for `queryType` into db / deserialize /
 * remainder for the stacked "where does the time go" bars. The remainder is
 * `max(0, wall_p50 - db_p50 - deserialize_p50)` — the API route + network the
 * split timing doesn't attribute. This is the ONE derived quantity in the
 * dashboard; selftest pins it.
 */
export function timingBreakdown(
  data: BenchmarkData,
  f: CellFilter,
  queryType: string,
): TimingSegments[] {
  return latencyDistribution(data, f, queryType).map(({ arm, runId, box }) => {
    const db = box.dbP50 ?? 0;
    const deserialize = box.deserializeP50 ?? 0;
    const total = box.p50;
    const remainder = Math.max(0, total - db - deserialize);
    return { arm, runId, db, deserialize, remainder, total };
  });
}

export interface SaturationPoint {
  targetConcurrency: number;
  achievedConcurrency: number | null;
  throughputRps: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  nErrors: number;
}
export interface SaturationCurve {
  arm: string;
  points: SaturationPoint[];
}

/**
 * Per-arm concurrency-saturation curves: for each arm, the runs across the
 * concurrency sweep, sorted by target concurrency. x is the achieved (Little's
 * law) concurrency; y can be throughput or p95 latency. Uses the exporter's
 * per-run overall percentiles (across all query types).
 */
export function saturationCurves(data: BenchmarkData, f: CellFilter): SaturationCurve[] {
  const runs = filterRuns(data, f);
  const byArm = new Map<string, RunRow[]>();
  for (const r of runs) {
    const arr = byArm.get(r.arm);
    if (arr) arr.push(r);
    else byArm.set(r.arm, [r]);
  }
  const curves: SaturationCurve[] = [];
  for (const [arm, rs] of byArm) {
    const points = rs
      .slice()
      .sort((a, b) => a.targetConcurrency - b.targetConcurrency)
      .map((r) => ({
        targetConcurrency: r.targetConcurrency,
        achievedConcurrency: r.achievedConcurrency,
        throughputRps: r.throughputRps,
        p50Ms: r.overallP50Ms,
        p95Ms: r.overallP95Ms,
        nErrors: r.nErrors,
      }));
    curves.push({ arm, points });
  }
  return curves;
}

export interface Bifurcation {
  /** Gene-view boxes — the queries the cache CAN answer (O(1) lookup). */
  cacheable: ArmBox[];
  /** Region/search/variant boxes — the tail the cache CANNOT answer. */
  uncacheable: ArmBox[];
  /** The arms that are genes-only caches (rendered with the honest framing). */
  cacheArms: string[];
}

/**
 * Bifurcated reporting for the cache arms (DESIGN "Bifurcated reporting
 * (fairness)"). Splits the cell's latency boxes by query_class so the dashboard
 * NEVER averages a genes-only cache across the whole workload. The cacheable
 * panel contrasts gcs-cache O(1) lookups against DB gene-view latency; the
 * uncacheable panel shows the cache falling back to the hail-gcs baseline.
 *
 * `queryClass` is taken from the box (set by the runner), not re-derived, so the
 * split is exactly the runner's classification.
 */
export function cacheBifurcation(data: BenchmarkData, f: CellFilter): Bifurcation {
  const runs = filterRuns(data, f);
  const byRun = boxByRun(data);
  const cacheable: ArmBox[] = [];
  const uncacheable: ArmBox[] = [];
  for (const r of runs) {
    for (const box of byRun.get(r.id) ?? []) {
      const entry: ArmBox = {
        arm: r.arm,
        runId: r.id,
        queryType: box.queryType,
        queryClass: box.queryClass,
        box,
      };
      if (box.queryClass === 'cacheable') cacheable.push(entry);
      else uncacheable.push(entry);
    }
  }
  const cacheArms = [...new Set(runs.map((r) => r.arm).filter(isGcsCacheArm))].sort();
  return { cacheable, uncacheable, cacheArms };
}

export interface EndToEndBar {
  arm: string;
  runId: string;
  tier: string;
  queryType: string;
  /** Hot-query time (ms): network RTT wait + wasm decode for axis-3; p50 for axis-2. */
  hotMs: number;
  networkRttMs: number | null;
  wasmDecodeMs: number | null;
  /** One-time WASM module init (ms) — shown SEPARATELY, never folded into hotMs. */
  wasmInitMs: number | null;
  rttCount: number | null;
}

/**
 * "End-to-End Client Latency" grouping: axis-2 (live prod / rust-stack) and
 * axis-3 (client-wasm) together, because axis-3 is only comparable to a
 * full client round-trip — never to an in-zone warm DB query (DESIGN axis-3
 * framing). The one-time `wasmInitMs` is carried separately so the chart can
 * grey it out and never present it as per-query latency.
 */
export function endToEndLatency(data: BenchmarkData, f: CellFilter): EndToEndBar[] {
  const runs = data.runs.filter(
    (r) =>
      (r.tier === 'axis2' || r.tier === 'client-wasm') &&
      (!f.scale || r.scale === f.scale) &&
      (f.targetConcurrency == null || r.targetConcurrency === f.targetConcurrency),
  );
  const byRun = boxByRun(data);
  const out: EndToEndBar[] = [];
  for (const r of runs) {
    for (const box of byRun.get(r.id) ?? []) {
      const networkRttMs = box.networkRttP50;
      const wasmDecodeMs = box.wasmDecodeP50;
      const hotMs =
        r.tier === 'client-wasm'
          ? (networkRttMs ?? 0) + (wasmDecodeMs ?? 0)
          : box.p50;
      out.push({
        arm: r.arm,
        runId: r.id,
        tier: r.tier,
        queryType: box.queryType,
        hotMs,
        networkRttMs,
        wasmDecodeMs,
        wasmInitMs: box.wasmInitP50,
        rttCount: box.rttCountP50,
      });
    }
  }
  return out;
}

export interface FootprintFilter {
  scale?: string;
  schemaWidth?: string;
}

/** Disk/cost table rows for the chosen scale+width, arms in canonical order. */
export function footprintTable(data: BenchmarkData, f: FootprintFilter): Footprint[] {
  return data.footprints
    .filter((x) => (!f.scale || x.scale === f.scale) && (!f.schemaWidth || x.schemaWidth === f.schemaWidth))
    .slice()
    .sort((a, b) => a.arm.localeCompare(b.arm));
}

/** Distinct values of a DoE axis present in the data (for dropdowns). */
export function distinct<K extends keyof RunRow>(data: BenchmarkData, key: K): Array<RunRow[K]> {
  return [...new Set(data.runs.map((r) => r[key]))];
}

export interface ValidityRow {
  runId: string;
  arm: string;
  tier: string;
  targetConcurrency: number;
  achievedConcurrency: number | null;
  nErrors: number;
  coldAssertPass: boolean | null;
  coldAssertRatio: number | null;
  oraclePass: boolean | null;
}

/**
 * Provenance/validity audit rows surfaced in the dashboard so a reviewer can see
 * whether each cell's data is trustworthy: did the cold protocol actually evict
 * caches (cold>warm), did the equivalence oracle pass, were there errors, did
 * achieved concurrency track the target. This is what the HUMAN GATE inspects.
 */
export function validityAudit(data: BenchmarkData, f: CellFilter): ValidityRow[] {
  return filterRuns(data, f).map((r) => ({
    runId: r.id,
    arm: r.arm,
    tier: r.tier,
    targetConcurrency: r.targetConcurrency,
    achievedConcurrency: r.achievedConcurrency,
    nErrors: r.nErrors,
    coldAssertPass: r.coldAssertPass,
    coldAssertRatio: r.coldAssertRatio,
    oraclePass: r.oraclePass,
  }));
}
