#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * gnomad-bench — Phase 7 Axis-3 (browser-direct) harness driver.
 *
 * Drives the two client-side topologies from a headless browser and lands their
 * metrics in the SAME Phase-5 SQLite store (`benchmark/schema.sql`), flagged
 * `tier='client-wasm'`, so the Phase-6 dashboard's "End-to-End Client Latency"
 * figure reads them with no special-casing:
 *
 *   - `wasm-gcs-cached`  : browser `fetch()`es `{gene_id}.json` (1 RTT, no WASM).
 *   - `wasm-gcs-duckdb`  : DuckDB-WASM over Parquet on GCS via HTTP Range reads.
 *
 * The browser page (`frontend/bench-harness.html` → `src/wasm/duckdb.ts`) does the
 * measurement *collection* (wall, decode, one-time WASM init, raw
 * `PerformanceResourceTiming` samples); THIS file does the *aggregation* (RTT
 * count, network-RTT span, payload bytes) and the SQLite write. Keeping the math
 * here makes it unit-testable without a browser (benchmark/selftest.ts), and the
 * Playwright dependency only loads under `--execute`.
 *
 * CONTRACT — the axis-3 columns the dashboard consumes (do NOT rename; the
 * "End-to-End Client Latency" figure reads them by name, a mismatch renders empty):
 *   requests: rtt_count, network_rtt_ms, wasm_decode_ms, wasm_init_ms,
 *             latency_wall_ms, payload_bytes, query_type, query_class
 *   runs:     tier='client-wasm', arm, scale, schema_width, cache_mode,
 *             target_concurrency
 * These columns ALREADY EXIST in schema.sql (reserved for Phase 7) — this writer
 * fills them; it adds no columns.
 *
 * ───────────────────────────────────────────────────────────────────────────────
 * BUILD-FIRST: validated with a SYNTHETIC metric source (no browser, no GCS) in
 * benchmark/selftest.ts. The real run — headless Chromium in the export bucket's
 * GCP zone, DuckDB-WASM from jsDelivr, Range reads against the CORS bucket — is the
 * human-gated final pass. Acceptance checks that need real data/infra (CORS Range
 * fetch actually succeeds; DuckDB-WASM rows == the `duckdb` arm oracle) are
 * DEFERRED — see docs/phase7-axis3.md "Execution (final pass)".
 * ───────────────────────────────────────────────────────────────────────────────
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');

// ===========================================================================
// Wire shapes (mirror frontend/src/wasm/duckdb.ts — the two sides agree on these)
// ===========================================================================

export type Scale = 'smoke' | 'subset' | 'full';
export type Width = 'full' | 'browser-minimal';
export type QueryClass = 'cacheable' | 'uncacheable';
export type Phase = 'warmup' | 'measure';
export type Axis3Arm = 'wasm-gcs-cached' | 'wasm-gcs-duckdb';
export type Axis3Variant = 'cached' | 'duckdb';

/** Serializable subset of PerformanceResourceTiming (one network fetch). */
export interface ResourceTimingSample {
  name: string;
  startTime: number;
  requestStart: number;
  responseStart: number;
  responseEnd: number;
  transferSize: number;
  encodedBodySize: number;
  decodedBodySize: number;
}

/** One query's raw browser-side measurement (returned by the page). */
export interface BrowserMeasurement {
  wallMs: number;
  decodeMs: number;
  initMs: number | null;
  bodyBytes: number | null;
  resourceSamples: ResourceTimingSample[];
  rowCount: number;
}

export interface HarnessQuery {
  variant: Axis3Variant;
  queryType: string;
  queryClass: QueryClass;
  geneId?: string;
  region?: { contig: string; start: number; end: number };
}

// ===========================================================================
// Pure aggregation (unit-tested in selftest.ts — the "no transform bug" surface)
// ===========================================================================

export interface ResourceSummary {
  /** Number of network round-trips the query fired (the headline axis-3 metric). */
  rttCount: number;
  /** Network wall span (ms): last responseEnd − first requestStart across fetches. */
  networkSpanMs: number;
  /** Total transferred bytes (transferSize, falling back to body sizes). */
  payloadBytes: number;
}

/**
 * Reduce a query's resource-timing samples to count / network-span / bytes.
 * `networkSpanMs` is the *span* of the (possibly overlapping) Range reads — last
 * responseEnd minus first requestStart — NOT the sum of their durations, which
 * would double-count the parallel column-chunk fetches DuckDB-WASM issues. The
 * span is the honest network wall-time; the dependent footer→stats→data floor is
 * captured by `rttCount`.
 */
export function summarizeResourceTimings(samples: ResourceTimingSample[]): ResourceSummary {
  if (samples.length === 0) return { rttCount: 0, networkSpanMs: 0, payloadBytes: 0 };
  let minStart = Infinity;
  let maxEnd = 0;
  let bytes = 0;
  for (const s of samples) {
    if (s.requestStart < minStart) minStart = s.requestStart;
    if (s.responseEnd > maxEnd) maxEnd = s.responseEnd;
    bytes += s.transferSize || s.encodedBodySize || s.decodedBodySize || 0;
  }
  return {
    rttCount: samples.length,
    networkSpanMs: Math.max(0, maxEnd - minStart),
    payloadBytes: bytes,
  };
}

/** One persisted `requests` row for an axis-3 measurement. */
export interface ClientWasmRecord {
  seq: number;
  queryType: string;
  queryClass: QueryClass;
  phase: Phase;
  statusCode: number;
  error: boolean;
  latencyWallMs: number;
  payloadBytes: number | null;
  rttCount: number;
  networkRttMs: number;
  wasmDecodeMs: number;
  /** One-time WASM module init (ms); null for the no-WASM cached arm. */
  wasmInitMs: number | null;
}

/**
 * Turn a raw browser measurement into a persisted record. The decomposition is
 * honest and chart-consistent: `network_rtt_ms + wasm_decode_ms == latency_wall`
 * per row (the dashboard stacks these two as the hot bar), so `network_rtt_ms`
 * is derived as `wall − decode` (clamped ≥ 0) rather than the raw resource span,
 * which can exceed wall when fetches overlap. `rtt_count` and `payload_bytes`
 * come from the resource samples (the directly-measured body length wins for the
 * single-blob cached path). `wasm_init_ms` is the session's one-time cost, stamped
 * on every measured duckdb row (the exporter medians it and the chart draws it as
 * a separate "init 1×" bar — never folded into the hot latency).
 */
export function measurementToRecord(
  m: BrowserMeasurement,
  q: HarnessQuery,
  seq: number,
  phase: Phase,
  sessionInitMs: number | null,
): ClientWasmRecord {
  const summary = summarizeResourceTimings(m.resourceSamples);
  const decode = Math.max(0, m.decodeMs);
  const networkRttMs = Math.max(0, m.wallMs - decode);
  const payloadBytes = m.bodyBytes ?? (summary.payloadBytes > 0 ? summary.payloadBytes : null);
  return {
    seq,
    queryType: q.queryType,
    queryClass: q.queryClass,
    phase,
    statusCode: 200,
    error: false,
    latencyWallMs: m.wallMs,
    payloadBytes,
    rttCount: summary.rttCount,
    networkRttMs,
    wasmDecodeMs: decode,
    wasmInitMs: sessionInitMs,
  };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

// ===========================================================================
// Workload → axis-3 query plan
// ===========================================================================

interface Workload {
  scale: string;
  queries: Record<string, Array<Record<string, string>>>;
}

export function loadWorkload(scale: Scale): Workload {
  const path = resolve(REPO, 'workloads', `${scale}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as Workload;
}

/** Parse a workload region id ("chr21-10400000-10500000") into coords. */
export function parseRegion(region: string): { contig: string; start: number; end: number } {
  const parts = region.split('-');
  if (parts.length < 3) throw new Error(`bad region id: ${region}`);
  const end = Number(parts[parts.length - 1]);
  const start = Number(parts[parts.length - 2]);
  const contig = parts.slice(0, parts.length - 2).join('-');
  return { contig, start, end };
}

/**
 * Build the round-robin query list for an arm. `wasm-gcs-cached` answers
 * gene-views (one blob GET each); `wasm-gcs-duckdb` answers ad-hoc regions
 * (the DESIGN split — the cache covers the hot gene path, DuckDB-WASM the tail).
 * Deterministic cycling over the pool keeps runs reproducible.
 */
export function buildArmQueries(arm: Axis3Arm, wl: Workload, count: number): HarnessQuery[] {
  const out: HarnessQuery[] = [];
  if (arm === 'wasm-gcs-cached') {
    const pool = wl.queries['gene-view'] ?? [];
    if (pool.length === 0) return out;
    for (let i = 0; i < count; i++) {
      const e = pool[i % pool.length];
      out.push({ variant: 'cached', queryType: 'gene-view', queryClass: 'cacheable', geneId: e.id });
    }
  } else {
    const pool = wl.queries['region-100kb'] ?? [];
    if (pool.length === 0) return out;
    for (let i = 0; i < count; i++) {
      const e = pool[i % pool.length];
      out.push({
        variant: 'duckdb',
        queryType: 'region-100kb',
        queryClass: 'uncacheable',
        region: parseRegion(e.region),
      });
    }
  }
  return out;
}

// ===========================================================================
// Metric sources — pluggable, mirroring run.ts's ColdProtocol injection.
// ===========================================================================

export interface MetricSource {
  /** Per-arm session init; returns the one-time WASM init ms (null for cached). */
  initArm(arm: Axis3Arm): Promise<number | null>;
  /** Measure a single query in the browser/session. */
  measure(arm: Axis3Arm, q: HarnessQuery): Promise<BrowserMeasurement>;
  close(): Promise<void>;
}

/** Bucket/object layout + harness page for the real browser source. */
export interface Axis3BucketConfig {
  /** HTTPS base for `{gene_id}.json` cache blobs. */
  cacheBaseUrl: string;
  /** HTTPS URL of the sorted browser-tuned Parquet. */
  parquetUrl: string;
  /** Served harness page (e.g. http://localhost:5174/bench-harness.html). */
  harnessUrl: string;
  duckdbModuleUrl?: string;
  contigColumn?: string;
  posColumn?: string;
}

/**
 * Deterministic synthetic source — NO browser, NO network. Produces plausible
 * resource-timing samples + wall/decode/init so the full aggregate→SQLite→export
 * path is exercised in selftest.ts. Seeded LCG (no Math.random) for reproducibility.
 */
export class SyntheticMetricSource implements MetricSource {
  private s: number;
  constructor(seed = 0xa3b1) {
    this.s = seed >>> 0;
  }
  private rnd(): number {
    this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0;
    return this.s / 0x100000000;
  }
  async initArm(arm: Axis3Arm): Promise<number | null> {
    // duckdb pays a one-time module-load + worker-instantiate cost; cached: none.
    return arm === 'wasm-gcs-duckdb' ? 380 + this.rnd() * 120 : null;
  }
  async measure(arm: Axis3Arm, _q: HarnessQuery): Promise<BrowserMeasurement> {
    const jitter = 0.85 + this.rnd() * 0.4;
    if (arm === 'wasm-gcs-cached') {
      // 1 RTT: a single blob GET. Network dominates; parse is cheap.
      const net = 42 * jitter;
      const decode = 4 * jitter;
      const bytes = 1_180_000 + Math.floor(this.rnd() * 80_000);
      const samples: ResourceTimingSample[] = [
        sample('cache/variants/ENSG.json', 0, net, bytes),
      ];
      return { wallMs: net + decode, decodeMs: decode, initMs: null, bodyBytes: bytes, resourceSamples: samples, rowCount: 1200 };
    }
    // duckdb: footer-size → footer/stats → 2 overlapping column-chunk Range reads.
    const rtts = [
      sample('variants.parquet#size', 0, 18 * jitter, 16),
      sample('variants.parquet#footer', 18 * jitter, 30 * jitter, 64_000),
      sample('variants.parquet#chunkA', 30 * jitter, 70 * jitter, 240_000),
      sample('variants.parquet#chunkB', 32 * jitter, 72 * jitter, 180_000),
    ];
    const wall = 72 * jitter + 26 * jitter; // network span + decode
    const decode = 26 * jitter;
    return { wallMs: wall, decodeMs: decode, initMs: null, bodyBytes: null, resourceSamples: rtts, rowCount: 300 };
  }
  async close(): Promise<void> {}
}

function sample(name: string, requestStart: number, responseEnd: number, bytes: number): ResourceTimingSample {
  return {
    name: `https://storage.googleapis.com/gnomad-bench-export/${name}`,
    startTime: requestStart,
    requestStart,
    responseStart: requestStart + (responseEnd - requestStart) * 0.7,
    responseEnd,
    transferSize: bytes,
    encodedBodySize: bytes,
    decodedBodySize: bytes,
  };
}

/**
 * Local structural types for the slice of Playwright the driver uses. Declared
 * here (not as an ambient `declare module 'playwright'`) so they NEVER conflict
 * with the real package's types once it is installed for the final pass. The
 * package is loaded via a non-literal `import()` specifier, which TypeScript types
 * as `any` without trying to resolve the module — so `benchmark/` type-checks with
 * playwright absent and runs against the real package when present.
 */
interface PwPage {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  waitForFunction(fn: (arg?: unknown) => unknown, arg?: unknown, opts?: { timeout?: number }): Promise<unknown>;
  evaluate<R, A = unknown>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  close(): Promise<void>;
}
interface PwBrowser {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwBrowserType {
  launch(opts?: { headless?: boolean; args?: string[] }): Promise<PwBrowser>;
}

async function loadChromium(): Promise<PwBrowserType> {
  const specifier = 'playwright'; // non-literal → tsc skips resolution (any)
  const mod = (await import(specifier)) as { chromium: PwBrowserType };
  return mod.chromium;
}

/**
 * Real source: drives a headless browser via Playwright. Loaded lazily so the
 * `playwright` package is only required under `--execute`. Navigates the harness
 * page (which installs `window.__benchHarness`), then drives `init()`/`runQuery()`
 * through `page.evaluate`. The page collects W3C resource-timing samples per query.
 */
export class BrowserMetricSource implements MetricSource {
  private cfg: Axis3BucketConfig;
  private headless: boolean;
  private browser: PwBrowser | null = null;
  private page: PwPage | null = null;
  private armReady: Axis3Arm | null = null;

  constructor(cfg: Axis3BucketConfig, headless = true) {
    this.cfg = cfg;
    this.headless = headless;
  }

  private harnessUrlFor(): string {
    const u = new URL(this.cfg.harnessUrl);
    u.searchParams.set('cacheBaseUrl', this.cfg.cacheBaseUrl);
    u.searchParams.set('parquetUrl', this.cfg.parquetUrl);
    if (this.cfg.duckdbModuleUrl) u.searchParams.set('duckdbModuleUrl', this.cfg.duckdbModuleUrl);
    if (this.cfg.contigColumn) u.searchParams.set('contigColumn', this.cfg.contigColumn);
    if (this.cfg.posColumn) u.searchParams.set('posColumn', this.cfg.posColumn);
    return u.toString();
  }

  async initArm(arm: Axis3Arm): Promise<number | null> {
    const chromium = await loadChromium();
    if (!this.browser) this.browser = await chromium.launch({ headless: this.headless });
    // Fresh page per arm so its resource-timing buffer / WASM session is isolated.
    this.page = await this.browser.newPage();
    await this.page.goto(this.harnessUrlFor(), { waitUntil: 'load' });
    await this.page.waitForFunction(
      () => (globalThis as { document?: { documentElement: { getAttribute(n: string): string | null } } }).document
        ?.documentElement.getAttribute('data-bench-ready') === '1',
      undefined,
      { timeout: 30_000 },
    );
    this.armReady = arm;
    if (arm !== 'wasm-gcs-duckdb') return null;
    const res = await this.page.evaluate(async () => {
      const h = (globalThis as { __benchHarness?: { init(): Promise<{ initMs: number | null }> } }).__benchHarness;
      if (!h) throw new Error('window.__benchHarness not installed');
      return h.init();
    });
    return res.initMs;
  }

  async measure(arm: Axis3Arm, q: HarnessQuery): Promise<BrowserMeasurement> {
    if (!this.page || this.armReady !== arm) {
      throw new Error(`measure() called before initArm(${arm})`);
    }
    return this.page.evaluate(
      async (query: HarnessQuery) => {
        const h = (globalThis as { __benchHarness?: { runQuery(x: HarnessQuery): Promise<BrowserMeasurement> } })
          .__benchHarness;
        if (!h) throw new Error('window.__benchHarness not installed');
        return h.runQuery(query);
      },
      q,
    );
  }

  async close(): Promise<void> {
    if (this.page) await this.page.close().catch(() => {});
    if (this.browser) await this.browser.close().catch(() => {});
    this.page = null;
    this.browser = null;
  }
}

// ===========================================================================
// SQLite persistence (the EXACT axis-3 columns; no new columns)
// ===========================================================================

const WIDTH_CODE: Record<Width, string> = { full: 'full', 'browser-minimal': 'bm' };

function applySchema(db: DatabaseSync): void {
  // schema.sql lives alongside this file (benchmark/), not the repo root.
  db.exec(readFileSync(resolve(HERE, 'schema.sql'), 'utf8'));
}

export interface Axis3CellResult {
  arm: Axis3Arm;
  records: ClientWasmRecord[];
  measureWallSecs: number;
}

/** Insert one axis-3 cell (a runs row + its requests rows) into the results DB. */
export function writeClientWasmCell(
  db: DatabaseSync,
  suiteId: string,
  scale: Scale,
  width: Width,
  apiUrl: string,
  gitSha: string | undefined,
  r: Axis3CellResult,
): string {
  const id = `${suiteId}:${r.arm}:${WIDTH_CODE[width]}:on:c1:client-wasm`;
  const measured = r.records.filter((x) => x.phase === 'measure' && !x.error);
  const warmupDiscarded = r.records.filter((x) => x.phase === 'warmup').length;
  const errors = r.records.filter((x) => x.error).length;
  const latencies = measured.map((x) => x.latencyWallMs);
  const wallSecs = r.measureWallSecs;
  // Axis 3 is single-flight (one headless browser); achieved concurrency ≈ 1.
  const achieved = wallSecs > 0 ? latencies.reduce((a, b) => a + b, 0) / 1000 / wallSecs : 0;
  const throughput = wallSecs > 0 ? measured.length / wallSecs : 0;

  db.prepare(
    `INSERT OR REPLACE INTO runs (
       id, suite_id, created_at, tier, scale, arm, schema_width, cache_mode,
       target_concurrency, achieved_concurrency, throughput_rps, wall_secs,
       n_measured, n_warmup_discarded, n_errors,
       cold_protocol_ran, cold_ms, warm_median_ms, cold_assert_pass, cold_assert_ratio,
       oracle_ran, oracle_pass, bandwidth_bytes_per_ms, api_url, git_sha, status, notes
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, suiteId, new Date().toISOString(), 'client-wasm', scale, r.arm, width, 'on',
    1, achieved, throughput, wallSecs,
    measured.length, warmupDiscarded, errors,
    0, null, null, null, null,
    0, null, null, apiUrl, gitSha ?? null, 'completed',
    'axis-3 browser-direct; in-zone RTT baseline (see docs/phase7-axis3.md HUMAN GATE)',
  );

  const rStmt = db.prepare(
    `INSERT INTO requests (
       run_id, seq, query_type, query_class, phase, status_code, error,
       latency_wall_ms, db_query_ms, deserialize_ms, payload_bytes, cache_header,
       transfer_ms, adjusted_server_ms, rtt_count, network_rtt_ms, wasm_decode_ms, wasm_init_ms
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  for (const rec of r.records) {
    rStmt.run(
      id, rec.seq, rec.queryType, rec.queryClass, rec.phase, rec.statusCode,
      rec.error ? 1 : 0, rec.latencyWallMs, null, null, rec.payloadBytes,
      'gcs', // cache_header: object-store origin (no API moka layer on axis 3)
      null, null, rec.rttCount, rec.networkRttMs, rec.wasmDecodeMs, rec.wasmInitMs,
    );
  }
  return id;
}

// ===========================================================================
// Orchestration
// ===========================================================================

export interface Axis3SuiteOptions {
  dbPath: string;
  suiteId: string;
  scale: Scale;
  width: Width;
  warmupCount: number;
  measureCount: number;
  /** null → dry-run (print the plan, write nothing). */
  source: MetricSource | null;
  arms?: Axis3Arm[];
  apiUrl?: string; // provenance (harness/bucket url)
  gitSha?: string;
}

export const DEFAULT_AXIS3_ARMS: Axis3Arm[] = ['wasm-gcs-cached', 'wasm-gcs-duckdb'];

/**
 * Run the axis-3 suite: for each arm, init the session, fire warmup+measure
 * queries through the metric source, aggregate, and persist. With `source: null`
 * (no `--execute`) it prints the Playwright plan and writes nothing — exactly how
 * run.ts's cold protocol prints SSH in dry-run.
 */
export async function runClientWasmSuite(opts: Axis3SuiteOptions): Promise<{ cells: number }> {
  const arms = opts.arms ?? DEFAULT_AXIS3_ARMS;
  const wl = loadWorkload(opts.scale);
  const total = opts.warmupCount + opts.measureCount;

  console.log(`\n=== Axis 3 (browser-direct, client-wasm) — scale=${opts.scale} ===`);

  if (!opts.source) {
    for (const arm of arms) {
      const qs = buildArmQueries(arm, wl, total);
      console.log(
        `  [axis3] DRY-RUN: would launch headless Chromium for ${arm}, ` +
          `run ${opts.warmupCount} warmup + ${opts.measureCount} measure ${arm === 'wasm-gcs-cached' ? 'blob GETs' : 'DuckDB-WASM region scans'} ` +
          `(${qs.length ? qs[0].queryType : 'no-queries'}), capture performance.getEntriesByType('resource').`,
      );
    }
    console.log('  [axis3] dry-run — pass --execute (with playwright installed, in-zone) to measure for real.');
    return { cells: 0 };
  }

  const db = new DatabaseSync(opts.dbPath);
  applySchema(db);
  let cells = 0;
  try {
    for (const arm of arms) {
      const queries = buildArmQueries(arm, wl, total);
      if (queries.length === 0) {
        console.log(`  [axis3] ${arm}: no workload queries for this arm — skipping.`);
        continue;
      }
      const sessionInit = await opts.source.initArm(arm);
      const records: ClientWasmRecord[] = [];
      let measureStart = 0;
      let measureEnd = 0;
      for (let i = 0; i < queries.length; i++) {
        const phase: Phase = i < opts.warmupCount ? 'warmup' : 'measure';
        const m = await opts.source.measure(arm, queries[i]);
        if (phase === 'measure' && measureStart === 0) measureStart = performance.now();
        records.push(measurementToRecord(m, queries[i], i, phase, arm === 'wasm-gcs-duckdb' ? sessionInit : null));
        if (phase === 'measure') measureEnd = performance.now();
      }
      const measureWallSecs = measureStart > 0 ? (measureEnd - measureStart) / 1000 : 0;
      const id = writeClientWasmCell(db, opts.suiteId, opts.scale, opts.width, opts.apiUrl ?? '', opts.gitSha, {
        arm,
        records,
        measureWallSecs,
      });
      const measured = records.filter((x) => x.phase === 'measure');
      const p50 = percentile(measured.map((x) => x.latencyWallMs), 0.5);
      const rtt = measured.length ? measured[0].rttCount : 0;
      console.log(
        `  ✓ ${arm}: n=${measured.length} p50=${p50.toFixed(1)}ms rtt=${rtt}` +
          (sessionInit != null ? ` wasm_init=${sessionInit.toFixed(0)}ms` : '') +
          ` → ${id}`,
      );
      cells += 1;
    }
  } finally {
    await opts.source.close();
    db.close();
  }
  console.log(`=== Axis 3 complete: ${cells} cell(s) written to ${opts.dbPath} ===`);
  return { cells };
}

// ===========================================================================
// CLI (standalone axis-3 run; run.ts also invokes runClientWasmSuite directly)
// ===========================================================================

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function isMain(): boolean {
  const entry = process.argv[1];
  return !!entry && import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
  (async () => {
    const scale = (arg('scale', 'subset') as Scale);
    const execute = flag('execute');
    const harnessUrl = arg('harness-url');
    const cacheBaseUrl = arg('cache-base-url');
    const parquetUrl = arg('parquet-url');
    let source: MetricSource | null = null;
    if (execute) {
      if (!harnessUrl || !cacheBaseUrl || !parquetUrl) {
        throw new Error('--execute needs --harness-url, --cache-base-url and --parquet-url');
      }
      source = new BrowserMetricSource({ harnessUrl, cacheBaseUrl, parquetUrl, duckdbModuleUrl: arg('duckdb-url') });
    }
    await runClientWasmSuite({
      dbPath: arg('db', resolve(REPO, 'results', 'bench.sqlite'))!,
      suiteId: arg('suite', 'axis3')!,
      scale,
      width: (arg('width', 'browser-minimal') as Width),
      warmupCount: Number(arg('warmup', '10')),
      measureCount: Number(arg('measure', '40')),
      source,
      apiUrl: harnessUrl,
    });
  })().catch((e) => {
    console.error('axis-3 driver failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
