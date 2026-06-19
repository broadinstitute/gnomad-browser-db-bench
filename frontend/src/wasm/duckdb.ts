/**
 * Axis-3 (browser-direct) client harness — Phase 7.
 *
 * Two topologies, no API server and no server-side datastore: the browser queries
 * object storage on the CORS-enabled export bucket directly over HTTP.
 *
 *   - `wasm-gcs-cached`  : a single `fetch()` of the precomputed `{gene_id}.json`
 *                          gene-view blob (the Phase-4 cache build output). **No
 *                          WASM**. Hot path only. → 1 RTT.
 *   - `wasm-gcs-duckdb`  : DuckDB-WASM over the browser-tuned Parquet (the Phase-2
 *                          export, ~100k-row groups, sorted `(contig,pos)`).
 *                          `SELECT … WHERE contig=? AND pos BETWEEN ?` runs
 *                          in-browser with row-group/statistics pruning over HTTP
 *                          Range reads. → 3–5 RTTs (footer → stats → column chunks).
 *
 * This module does the *measurement collection* only — it captures wall time, the
 * in-browser decode time, the one-time WASM init time, and the raw W3C
 * `PerformanceResourceTiming` samples for every network fetch a query fires. All
 * the aggregation (RTT count, network-RTT span, payload bytes → SQLite rows) lives
 * in the Node side (`benchmark/playwright.ts`) so the math is unit-testable without
 * a browser. The two sides share the `ResourceTimingSample` / `BrowserMeasurement`
 * wire shapes defined here.
 *
 * `installBenchHarness()` exposes `window.__benchHarness` so the Playwright driver
 * (running headless in the bucket's GCP zone) can call `init()` once and
 * `runQuery()` per workload item via `page.evaluate`.
 *
 * ───────────────────────────────────────────────────────────────────────────────
 * BUILD-FIRST: this file type-checks against the dashboard's strict tsconfig and is
 * NOT executed during the build. The real browser run (DuckDB-WASM module fetched
 * from jsDelivr, Range reads against `gs://<export>/parquet/…`, blob GETs against
 * `gs://<export>/cache/variants/…`) is the human-gated final pass. The
 * cross-phase CONTRACT this file must honor: the cache blob is a full
 * `GeneVariantsResponse { gene, variants, total }` (see docs/phase4-ingest.md), and
 * the Parquet predicate columns are `contig` / `pos` (see DESIGN.md axis 3).
 * ───────────────────────────────────────────────────────────────────────────────
 */

// ===========================================================================
// Cross-phase wire shapes (shared with benchmark/playwright.ts)
// ===========================================================================

/**
 * A serializable subset of `PerformanceResourceTiming` for one network fetch.
 * Passed back to the Node driver verbatim (structured-clone over the CDP bridge);
 * the driver derives `rtt_count`, `network_rtt_ms`, and `payload_bytes` from a
 * list of these. `transferSize`/`encodedBodySize` are only non-zero cross-origin
 * when the object carries `Timing-Allow-Origin` (GCS public objects do); the
 * driver falls back to the directly-measured body length when they are 0.
 */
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

/** One query's browser-side measurement; the Node side turns this into a row. */
export interface BrowserMeasurement {
  /** Total wall time the query took in the page (ms). */
  wallMs: number;
  /** In-browser decode/compute time (JSON.parse for cached; query exec for duckdb). */
  decodeMs: number;
  /** One-time WASM module init (ms) — only set on the session's first duckdb query. */
  initMs: number | null;
  /** Directly-measured response body length (bytes) when available (cached path). */
  bodyBytes: number | null;
  /** Raw resource-timing samples for the fetches THIS query fired. */
  resourceSamples: ResourceTimingSample[];
  /** Row count the query returned (sanity/oracle aid; not persisted directly). */
  rowCount: number;
}

export type Axis3Variant = 'cached' | 'duckdb';

/** A single workload item the harness can answer. */
export interface HarnessQuery {
  variant: Axis3Variant;
  queryType: string; // gene-view | region-100kb | …
  /** wasm-gcs-cached: the gene whose blob to GET. */
  geneId?: string;
  /** wasm-gcs-duckdb: the region to scan. */
  region?: { contig: string; start: number; end: number };
}

/** Bucket/object layout the harness reads from (HTTPS, CORS-enabled). */
export interface HarnessConfig {
  /**
   * Base HTTPS URL for the cache blobs, e.g.
   * `https://storage.googleapis.com/gnomad-bench-export/cache/variants`.
   * `{gene_id}.json` is appended.
   */
  cacheBaseUrl: string;
  /**
   * Full HTTPS URL of the sorted Parquet, e.g.
   * `https://storage.googleapis.com/gnomad-bench-export/parquet/subset/variants.parquet`.
   */
  parquetUrl: string;
  /** DuckDB-WASM ESM entry (jsDelivr `+esm`); overridable for pinning/mirroring. */
  duckdbModuleUrl?: string;
  /** Parquet predicate columns (must match the genohype export schema). */
  contigColumn?: string;
  posColumn?: string;
}

// ===========================================================================
// Cache-blob shape (mirror of the Phase-4 {gene_id}.json contract)
// ===========================================================================

export interface Variant {
  variant_id: string;
  pos: number;
  ref: string;
  alt: string;
  [k: string]: unknown;
}
export interface GeneMeta {
  gene_id: string;
  symbol?: string;
  chrom?: string;
  start?: number;
  stop?: number;
  [k: string]: unknown;
}
/** The single shape three consumers agree on (1d backend, cache builder, axis-3). */
export interface GeneVariantsResponse {
  gene: GeneMeta;
  variants: Variant[];
  total: number;
}

// ===========================================================================
// Resource-timing collection (browser-only helpers)
// ===========================================================================

const now = (): number =>
  typeof performance !== 'undefined' ? performance.now() : Date.now();

/** Drop the resource-timing buffer so the next query's fetches are isolated. */
function resetResourceTimings(): void {
  if (typeof performance !== 'undefined' && performance.clearResourceTimings) {
    performance.clearResourceTimings();
  }
}

/**
 * Snapshot the resource-timing entries whose URL starts with `urlPrefix` (the
 * objects this query touched). Returns plain, structured-clone-safe samples.
 */
function collectResourceSamples(urlPrefix: string): ResourceTimingSample[] {
  if (typeof performance === 'undefined' || !performance.getEntriesByType) return [];
  const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  const out: ResourceTimingSample[] = [];
  for (const e of entries) {
    if (urlPrefix && !e.name.startsWith(urlPrefix)) continue;
    out.push({
      name: e.name,
      startTime: e.startTime,
      requestStart: e.requestStart,
      responseStart: e.responseStart,
      responseEnd: e.responseEnd,
      transferSize: e.transferSize ?? 0,
      encodedBodySize: e.encodedBodySize ?? 0,
      decodedBodySize: e.decodedBodySize ?? 0,
    });
  }
  return out;
}

// ===========================================================================
// wasm-gcs-cached — single blob GET, no WASM
// ===========================================================================

export class CachedClient {
  private readonly base: string;
  constructor(cacheBaseUrl: string) {
    this.base = cacheBaseUrl.replace(/\/$/, '');
  }

  blobUrl(geneId: string): string {
    return `${this.base}/${encodeURIComponent(geneId)}.json`;
  }

  /** GET `{gene_id}.json`, parse it, and time the fetch (network) vs parse (decode). */
  async fetchGene(geneId: string): Promise<BrowserMeasurement> {
    const url = this.blobUrl(geneId);
    resetResourceTimings();
    const t0 = now();
    const resp = await fetch(url, { method: 'GET' });
    const buf = await resp.arrayBuffer();
    const tNet = now();
    const text = new TextDecoder().decode(buf);
    const parsed = JSON.parse(text) as GeneVariantsResponse;
    const t1 = now();
    return {
      wallMs: t1 - t0,
      decodeMs: t1 - tNet, // JSON.parse + decode
      initMs: null, // no WASM on the cached path
      bodyBytes: buf.byteLength,
      resourceSamples: collectResourceSamples(this.base),
      rowCount: Array.isArray(parsed.variants) ? parsed.variants.length : 0,
    };
  }
}

// ===========================================================================
// wasm-gcs-duckdb — DuckDB-WASM over Parquet on GCS via HTTP Range reads
// ===========================================================================

/** Minimal structural type for the DuckDB-WASM ESM surface we use. */
interface DuckDbModule {
  getJsDelivrBundles(): unknown;
  selectBundle(bundles: unknown): Promise<{
    mainModule: string;
    mainWorker: string | null;
    pthreadWorker: string | null;
  }>;
  ConsoleLogger: new () => unknown;
  AsyncDuckDB: new (logger: unknown, worker: unknown) => DuckDbHandle;
}
interface DuckDbHandle {
  instantiate(mainModule: string, pthreadWorker: string | null): Promise<void>;
  connect(): Promise<DuckDbConnection>;
}
interface DuckDbConnection {
  query(sql: string): Promise<{ numRows: number; toArray(): unknown[] }>;
  close(): Promise<void>;
}

const DEFAULT_DUCKDB_MODULE =
  'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm';

export class DuckDbClient {
  private readonly parquetUrl: string;
  private readonly moduleUrl: string;
  private readonly contigCol: string;
  private readonly posCol: string;
  private conn: DuckDbConnection | null = null;
  /** Set once, after the first successful init; mirrors the one-time WASM cost. */
  private initMs: number | null = null;

  constructor(cfg: HarnessConfig) {
    this.parquetUrl = cfg.parquetUrl;
    this.moduleUrl = cfg.duckdbModuleUrl ?? DEFAULT_DUCKDB_MODULE;
    this.contigCol = cfg.contigColumn ?? 'contig';
    this.posCol = cfg.posColumn ?? 'pos';
  }

  /**
   * One-time module load + worker instantiation + connection. Returns the
   * measured init cost (ms); subsequent calls are a no-op returning 0 so the
   * one-time cost is attributed to exactly one query.
   */
  async init(): Promise<number> {
    if (this.conn) return 0;
    const t0 = now();
    // Runtime CDN import — typed locally so the dashboard build needs no
    // @duckdb/duckdb-wasm dependency. @vite-ignore keeps Vite from bundling it.
    const duckdb = (await import(/* @vite-ignore */ this.moduleUrl)) as DuckDbModule;
    const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
    const worker = bundle.mainWorker ? new Worker(bundle.mainWorker) : null;
    const logger = new duckdb.ConsoleLogger();
    const db = new duckdb.AsyncDuckDB(logger, worker);
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
    this.conn = await db.connect();
    this.initMs = now() - t0;
    return this.initMs;
  }

  /**
   * Run a region scan against the Parquet on GCS. DuckDB-WASM reads the footer +
   * row-group statistics, prunes to the row groups whose `(contig,pos)` min/max
   * overlap the predicate, and Range-fetches only those column chunks. The first
   * call after `init()` carries the one-time `initMs`.
   */
  async queryRegion(contig: string, start: number, end: number): Promise<BrowserMeasurement> {
    const firstInit = this.initMs;
    this.initMs = null; // attribute the init cost to this (first) query only
    if (!this.conn) throw new Error('DuckDbClient.init() must run before queryRegion()');
    const sql =
      `SELECT * FROM parquet_scan('${this.parquetUrl}') ` +
      `WHERE ${this.contigCol} = '${contig.replace(/'/g, "''")}' ` +
      `AND ${this.posCol} BETWEEN ${Math.trunc(start)} AND ${Math.trunc(end)}`;
    resetResourceTimings();
    const t0 = now();
    const res = await this.conn.query(sql);
    const wallMs = now() - t0;
    const samples = collectResourceSamples(this.parquetUrl);
    // decode = wall minus the network span of the Range reads (clamped ≥ 0).
    const net = networkSpanMs(samples);
    return {
      wallMs,
      decodeMs: Math.max(0, wallMs - net),
      initMs: firstInit,
      bodyBytes: null, // duckdb assembles many chunks; bytes come from samples
      resourceSamples: samples,
      rowCount: res.numRows,
    };
  }
}

/** Network wall span (ms) across a query's fetches: last responseEnd − first requestStart. */
function networkSpanMs(samples: ResourceTimingSample[]): number {
  if (samples.length === 0) return 0;
  let minStart = Infinity;
  let maxEnd = 0;
  for (const s of samples) {
    if (s.requestStart < minStart) minStart = s.requestStart;
    if (s.responseEnd > maxEnd) maxEnd = s.responseEnd;
  }
  return Math.max(0, maxEnd - minStart);
}

// ===========================================================================
// Harness install — the Playwright entry point
// ===========================================================================

export interface BenchHarness {
  /** Initialize the DuckDB session once; returns its one-time init cost (ms). */
  init(): Promise<{ initMs: number | null }>;
  /** Run one workload item and return its raw measurement. */
  runQuery(q: HarnessQuery): Promise<BrowserMeasurement>;
}

declare global {
  interface Window {
    __benchHarness?: BenchHarness;
  }
}

/**
 * Build the harness for a config and attach it to `window.__benchHarness`.
 * Idempotent. The Playwright driver waits for `window.__benchHarness` then drives
 * `init()` + `runQuery()` over the workload (see benchmark/playwright.ts).
 */
export function installBenchHarness(cfg: HarnessConfig): BenchHarness {
  const cached = new CachedClient(cfg.cacheBaseUrl);
  const duck = new DuckDbClient(cfg);
  const harness: BenchHarness = {
    async init() {
      const initMs = await duck.init();
      return { initMs };
    },
    async runQuery(q: HarnessQuery) {
      if (q.variant === 'cached') {
        if (!q.geneId) throw new Error('cached query needs a geneId');
        return cached.fetchGene(q.geneId);
      }
      if (!q.region) throw new Error('duckdb query needs a region');
      return duck.queryRegion(q.region.contig, q.region.start, q.region.end);
    },
  };
  if (typeof window !== 'undefined') window.__benchHarness = harness;
  return harness;
}
