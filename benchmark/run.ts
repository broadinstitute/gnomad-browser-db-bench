#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * gnomad-bench — Phase 5 Workload Runner.
 *
 * Drives the Design-of-Experiments (DoE) sweep against the shared Rust
 * `VariantBackend` API (gnomad-browser-lite), executes the strict cold-cache
 * protocol, runs concurrency sweeps with warmup discard, parses the API's
 * split-timing (`Server-Timing: db;dur=…, deserialize;dur=…`) and `x-cache`
 * headers, performs the axis-2 transfer-time subtraction, and persists rigorous
 * percentile metrics to the SQLite store defined in `schema.sql`.
 *
 * Reuses concepts from:
 *   - gnomad-lr/development/benchmark-haplotype.ts  (fetch + per-query stats)
 *   - axaou-rust/axaou-server/src/loadtest/db.rs    (runs/requests SQLite shape)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * BUILD-FIRST SCOPE: this file is validated with SYNTHETIC LOCAL FIXTURES only
 * (see selftest.ts + mockapi.ts). It does NOT, on its own, touch real infra. The
 * cold protocol's SSH calls and the equivalence oracle's `cargo test` only fire
 * under `--execute`; without it they are printed (dry-run). Real timed runs are
 * the human-gated final pass — see docs/phase5-runner.md "Execution (final pass)".
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  runClientWasmSuite,
  BrowserMetricSource,
  type MetricSource,
  type Axis3BucketConfig,
} from './playwright.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');

// ===========================================================================
// Types
// ===========================================================================

export type Scale = 'smoke' | 'subset' | 'full';
export type Tier = 'axis1' | 'axis2' | 'client-wasm';
export type Width = 'full' | 'browser-minimal';
export type CacheMode = 'off' | 'on';
export type Phase = 'cold' | 'warmup' | 'measure';
export type QueryClass = 'cacheable' | 'uncacheable';

/** A single concrete query instance (one workload item). */
export interface QueryInstance {
  queryType: string; // gene-view | region-100kb | variant-by-id | search
  queryClass: QueryClass;
  /** Path + query string relative to the API base (e.g. "/api/gene/ENSG…/variants"). */
  path: string;
}

/** One measured request record (mirrors a `requests` row). */
export interface RequestRecord {
  seq: number;
  queryType: string;
  queryClass: QueryClass;
  phase: Phase;
  statusCode: number | null;
  error: boolean;
  latencyWallMs: number;
  dbQueryMs: number | null;
  deserializeMs: number | null;
  payloadBytes: number | null;
  cacheHeader: string | null;
  transferMs: number | null;
  adjustedServerMs: number | null;
}

/** A single DoE cell to measure. */
export interface Cell {
  tier: Tier;
  scale: Scale;
  arm: string;
  width: Width;
  cache: CacheMode;
  concurrency: number;
  /** Run the cold protocol + cold/warm assertion before this cell. */
  coldProtocol: boolean;
}

export interface RunnerOptions {
  scale: Scale;
  apiUrl: string;
  dbPath: string;
  arms: string[];
  widths: Width[];
  caches: CacheMode[];
  concurrencies: number[];
  warmupCount: number;
  measureCount: number;
  coldWarmProbes: number;
  coldAssertRatio: number;
  execute: boolean; // real SSH + cargo-test oracle
  axis2: boolean;
  axis2Concurrencies: number[];
  prodUrl?: string;
  bandwidthProbeUrl?: string;
  oracle: boolean;
  /** Self-test only: hit this URL to simulate a cache clear instead of SSH. */
  coldResetUrl?: string;
  gitSha?: string;
  /**
   * Bearer token for a private (IAM-gated) Cloud Run API. When set, every
   * request carries `Authorization: Bearer <token>`. Identity tokens expire
   * (~1h) — for long full-scale suites refresh out-of-band; smoke/subset runs
   * finish well inside the window. Resolve via `--auth-token` or `--auth-gcloud`.
   */
  authToken?: string;

  // --- axis 3 (browser-direct / client-wasm) ------------------------------
  /** Run the Phase-7 Playwright (client-wasm) step after axis 1/2. */
  axis3: boolean;
  /** Served harness page (frontend/bench-harness.html) for the headless browser. */
  axis3HarnessUrl?: string;
  /** HTTPS base for `{gene_id}.json` cache blobs (wasm-gcs-cached). */
  axis3CacheBaseUrl?: string;
  /** HTTPS URL of the sorted browser-tuned Parquet (wasm-gcs-duckdb). */
  axis3ParquetUrl?: string;
  /** Optional DuckDB-WASM ESM override (default jsDelivr). */
  axis3DuckdbUrl?: string;
}

// ===========================================================================
// Pure helpers (exported for selftest)
// ===========================================================================

/**
 * Nearest-rank percentile. `p` in [0,1]. NEVER a mean — the design mandates
 * percentile-only reporting (DESIGN.md → "Warm + concurrency sweep").
 * Returns NaN for an empty input.
 */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  // nearest-rank: rank = ceil(p * n), clamped to [1, n]; index = rank-1.
  const rank = Math.ceil(p * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

/**
 * Parse a W3C `Server-Timing` header into a metric→ms map.
 * e.g. "db;dur=12.3, deserialize;dur=4.5" → { db: 12.3, deserialize: 4.5 }.
 */
export function parseServerTiming(header: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  if (!header) return out;
  for (const part of header.split(',')) {
    const segs = part.split(';').map((s) => s.trim());
    const name = segs[0];
    if (!name) continue;
    for (const seg of segs.slice(1)) {
      const m = seg.match(/^dur=([0-9.]+)$/);
      if (m) out[name] = parseFloat(m[1]);
    }
  }
  return out;
}

/**
 * Achieved concurrency via Little's law: L = Σ(latency) / wall.
 * This is the true mean number of in-flight requests — a more faithful
 * "achieved vs target" check than requests/sec (which is throughput, not
 * concurrency). Returns 0 if the window has no duration.
 */
export function achievedConcurrency(latenciesMs: number[], wallSecs: number): number {
  if (wallSecs <= 0) return 0;
  const sumSecs = latenciesMs.reduce((a, b) => a + b, 0) / 1000;
  return sumSecs / wallSecs;
}

/** Transfer time (ms) for a payload given calibrated bandwidth (bytes/ms). */
export function transferMs(payloadBytes: number, bytesPerMs: number): number {
  if (bytesPerMs <= 0) return 0;
  return payloadBytes / bytesPerMs;
}

// ===========================================================================
// Query-type → endpoint contract (matches gnomad-browser-lite/backend main.rs)
// ===========================================================================

const CACHEABLE_TYPES = new Set(['gene-view']);

function classOf(queryType: string): QueryClass {
  return CACHEABLE_TYPES.has(queryType) ? 'cacheable' : 'uncacheable';
}

/** Build the API path for a workload entry. `?no_cache=true` is appended later. */
function buildPath(queryType: string, entry: Record<string, string>): string {
  switch (queryType) {
    case 'gene-view':
      // GET /api/gene/:gene_id/variants -> GeneVariantsResponse
      return `/api/gene/${encodeURIComponent(entry.id)}/variants`;
    case 'region-100kb':
      // GET /api/region/:region_id  (region_id e.g. "chr21-10400000-10500000")
      return `/api/region/${encodeURIComponent(entry.region)}`;
    case 'variant-by-id':
      // GET /api/variant/:variant_id  (e.g. "21-10400123-G-A")
      return `/api/variant/${encodeURIComponent(entry.id)}`;
    case 'search':
      // GET /api/search?q=…&limit=…
      return `/api/search?q=${encodeURIComponent(entry.q)}&limit=10`;
    default:
      throw new Error(`unknown query type: ${queryType}`);
  }
}

interface Workload {
  scale: string;
  weights: Record<string, number>;
  queries: Record<string, Array<Record<string, string>>>;
}

function loadWorkload(scale: Scale): Workload {
  const path = resolve(REPO, 'workloads', `${scale}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as Workload;
}

/**
 * Expand a workload into a weighted, deterministic round-robin sequence of
 * `count` query instances. Deterministic ordering (no RNG) keeps runs
 * reproducible — a publication requirement.
 */
export function buildSequence(wl: Workload, count: number): QueryInstance[] {
  const types = Object.keys(wl.queries).filter((t) => (wl.queries[t] ?? []).length > 0);
  // Largest-remainder apportionment of `count` across types by weight.
  const totalWeight = types.reduce((a, t) => a + (wl.weights[t] ?? 0), 0) || types.length;
  const quotas = types.map((t) => {
    const w = wl.weights[t] ?? (1 / types.length) * totalWeight;
    return { type: t, exact: (w / totalWeight) * count };
  });
  const alloc: Record<string, number> = {};
  let assigned = 0;
  for (const q of quotas) {
    alloc[q.type] = Math.floor(q.exact);
    assigned += alloc[q.type];
  }
  // distribute the remainder to the largest fractional parts
  const rema = quotas
    .map((q) => ({ type: q.type, frac: q.exact - Math.floor(q.exact) }))
    .sort((a, b) => b.frac - a.frac);
  let i = 0;
  while (assigned < count && rema.length > 0) {
    alloc[rema[i % rema.length].type] += 1;
    assigned += 1;
    i += 1;
  }
  // Round-robin interleave so concurrency sees a representative mix, not blocks.
  const cursors: Record<string, number> = {};
  for (const t of types) cursors[t] = 0;
  const seq: QueryInstance[] = [];
  let remaining = { ...alloc };
  while (seq.length < count) {
    let progressed = false;
    for (const t of types) {
      if ((remaining[t] ?? 0) <= 0) continue;
      const pool = wl.queries[t];
      const entry = pool[cursors[t] % pool.length];
      cursors[t] += 1;
      remaining[t] -= 1;
      seq.push({ queryType: t, queryClass: classOf(t), path: buildPath(t, entry) });
      progressed = true;
      if (seq.length >= count) break;
    }
    if (!progressed) break;
  }
  return seq;
}

// ===========================================================================
// Cold-cache protocol
// ===========================================================================

/**
 * SSH commands that evict OS page cache + DB-internal caches on a DB VM, per
 * DESIGN.md "Cold vs warm". Keyed by arm. Arms with no server-side DB VM
 * (hail-gcs, gcs-cache-*, wasm-*) have no commands — GCS is uncacheable, and the
 * gcs-cache arm's cache IS the system under test (cold == cache-miss).
 */
export function coldCommandsFor(arm: string): string[] {
  const dropCaches = 'sudo sync && echo 3 | sudo tee /proc/sys/vm/drop_caches';
  const base = (arm.startsWith('gcs-cache') || arm === 'hail-gcs' || arm.startsWith('wasm'))
    ? []
    : [dropCaches];
  switch (true) {
    case arm.startsWith('postgres'): // postgres-json (JSONB) + postgres-typed: same Postgres DB
    case arm.startsWith('tiered'): // tiered fast tier is Postgres
      return [...base, 'sudo systemctl restart postgresql'];
    case arm === 'clickhouse':
      return [...base, "clickhouse-client -q 'SYSTEM DROP MARK CACHE; SYSTEM DROP UNCOMPRESSED CACHE'"];
    case arm === 'es':
      return [...base, 'curl -s -X POST "localhost:9200/_cache/clear"'];
    default:
      return base;
  }
}

/**
 * The DB VM whose caches the cold protocol must clear for `arm`. Usually the
 * arm's own VM (`gnomad-bench-<scale>-db-<arm>`), but the tiered arms have no
 * VM of their own — their fast tier is the already-loaded Postgres arm, so the
 * cold protocol (drop_caches + restart postgresql, see `coldCommandsFor`) must
 * target the postgres VM.
 */
export function coldVmFor(arm: string, scale: Scale): string {
  // tiered (fast tier), postgres-json and postgres-typed have no VM of their
  // own — all run against the one loaded Postgres DB VM
  // (`gnomad-bench-<scale>-db-postgres`), so the cold protocol targets it.
  const host = (arm.startsWith('tiered') || arm.startsWith('postgres')) ? 'postgres' : arm;
  return `gnomad-bench-${scale}-db-${host}`;
}

/** Pluggable cache-clear strategy so selftest can substitute a mock reset. */
interface ColdProtocol {
  /** Returns true if a clear was actually issued (so the assertion is meaningful). */
  clear(arm: string, scale: Scale): Promise<boolean>;
}

class SshColdProtocol implements ColdProtocol {
  private execute: boolean;
  private project: string;
  private zone: string;
  constructor(execute: boolean, project = 'gnomadev', zone = 'us-east1-c') {
    this.execute = execute;
    this.project = project;
    this.zone = zone;
  }
  async clear(arm: string, scale: Scale): Promise<boolean> {
    const cmds = coldCommandsFor(arm);
    if (cmds.length === 0) {
      console.log(`  [cold] ${arm}: no DB cache to clear (GCS-backed / cache-is-SUT)`);
      return false;
    }
    const vm = coldVmFor(arm, scale);
    const remote = cmds.join(' && ');
    const ssh = `gcloud compute ssh ${vm} --project ${this.project} --zone ${this.zone} --tunnel-through-iap --command ${JSON.stringify(remote)}`;
    if (!this.execute) {
      console.log(`  [cold] DRY-RUN: ${ssh}`);
      return false; // nothing cleared → assertion will be marked "not run"
    }
    console.log(`  [cold] + ${ssh}`);
    execSync(ssh, { stdio: 'inherit' });
    return true;
  }
}

class HttpResetColdProtocol implements ColdProtocol {
  private resetUrl: string;
  constructor(resetUrl: string) {
    this.resetUrl = resetUrl;
  }
  async clear(arm: string, _scale: Scale): Promise<boolean> {
    // Self-test: tell the mock API to forget warm keys so the next hit is "cold".
    const u = new URL(this.resetUrl);
    u.searchParams.set('arm', arm);
    const resp = await fetch(u, { method: 'POST' });
    return resp.ok;
  }
}

// ===========================================================================
// HTTP request execution
// ===========================================================================

function withNoCache(path: string, cache: CacheMode): string {
  if (cache === 'on') return path;
  return path.includes('?') ? `${path}&no_cache=true` : `${path}?no_cache=true`;
}

/**
 * Auth headers applied to every benchmark/calibration fetch. Set once in
 * `runSuite` from `opts.authToken`; empty for the unauthenticated mock/local
 * API. A module-level holder keeps `executeRequest`/`calibrateBandwidth`
 * signatures unchanged (they're hot paths called from several call sites).
 */
let authHeaders: Record<string, string> = {};

async function executeRequest(
  apiUrl: string,
  q: QueryInstance,
  cache: CacheMode,
  seq: number,
  phase: Phase,
  bytesPerMs: number | null,
): Promise<RequestRecord> {
  const url = apiUrl.replace(/\/$/, '') + withNoCache(q.path, cache);
  const t0 = performance.now();
  let statusCode: number | null = null;
  let error = false;
  let dbQueryMs: number | null = null;
  let deserializeMs: number | null = null;
  let payloadBytes: number | null = null;
  let cacheHeader: string | null = null;
  try {
    const resp = await fetch(url, { method: 'GET', headers: authHeaders });
    statusCode = resp.status;
    cacheHeader = resp.headers.get('x-cache');
    const timing = parseServerTiming(resp.headers.get('server-timing'));
    if ('db' in timing) dbQueryMs = timing.db;
    if ('deserialize' in timing) deserializeMs = timing.deserialize;
    const body = await resp.arrayBuffer();
    payloadBytes = body.byteLength;
    if (!resp.ok) error = true;
  } catch {
    error = true;
  }
  const latencyWallMs = performance.now() - t0;
  let tMs: number | null = null;
  let adjusted: number | null = null;
  if (bytesPerMs != null && payloadBytes != null) {
    tMs = transferMs(payloadBytes, bytesPerMs);
    adjusted = Math.max(0, latencyWallMs - tMs);
  }
  return {
    seq,
    queryType: q.queryType,
    queryClass: q.queryClass,
    phase,
    statusCode,
    error,
    latencyWallMs,
    dbQueryMs,
    deserializeMs,
    payloadBytes,
    cacheHeader,
    transferMs: tMs,
    adjustedServerMs: adjusted,
  };
}

/**
 * Concurrency engine: maintain exactly `concurrency` in-flight requests until
 * `total` have completed, drawing round-robin from `seq`. The first
 * `warmupCount` (by dispatch order) are tagged `warmup` and excluded from
 * percentile math (DESIGN.md → discard first 10). Returns all records plus the
 * measure-window wall time used for achieved-concurrency / throughput.
 */
async function runConcurrencySweep(
  apiUrl: string,
  seq: QueryInstance[],
  cache: CacheMode,
  concurrency: number,
  warmupCount: number,
  total: number,
  bytesPerMs: number | null,
): Promise<{ records: RequestRecord[]; measureWallSecs: number }> {
  const records: RequestRecord[] = [];
  let dispatched = 0;
  let measureStart = 0;
  let measureEnd = 0;

  async function worker() {
    while (true) {
      const seqNo = dispatched;
      if (seqNo >= total) return;
      dispatched += 1;
      const phase: Phase = seqNo < warmupCount ? 'warmup' : 'measure';
      if (phase === 'measure' && measureStart === 0) measureStart = performance.now();
      const q = seq[seqNo % seq.length];
      const rec = await executeRequest(apiUrl, q, cache, seqNo, phase, bytesPerMs);
      records.push(rec);
      if (phase === 'measure') measureEnd = performance.now();
    }
  }

  const workers = Array.from({ length: Math.max(1, concurrency) }, () => worker());
  await Promise.all(workers);
  const measureWallSecs = measureStart > 0 ? (measureEnd - measureStart) / 1000 : 0;
  return { records, measureWallSecs };
}

// ===========================================================================
// Equivalence oracle (DESIGN.md → re-run result equivalence at scale)
// ===========================================================================

/**
 * Re-run the Rust result-equivalence oracle for `arm` against the DuckDB
 * reference before benchmarking it at scale. Halts the benchmark on mismatch.
 * Deferred to `--execute`; otherwise printed. Returns null if not run.
 */
function runOracle(arm: string, execute: boolean, env: Record<string, string>): boolean | null {
  // Oracle arm uses the single-store name (tiered-* and gcs-cache-* compare their
  // fast/served path against DuckDB).
  const testName = `oracle_${arm.replace(/-/g, '_')}_vs_duckdb`;
  const cmd = `cargo test --release --package backend ${testName} -- --nocapture`;
  if (!execute) {
    console.log(`  [oracle] DRY-RUN: ${cmd}`);
    return null;
  }
  try {
    console.log(`  [oracle] + ${cmd}`);
    execSync(cmd, { stdio: 'inherit', env: { ...process.env, ...env } });
    return true;
  } catch {
    return false;
  }
}

// ===========================================================================
// Axis-2 bandwidth calibration
// ===========================================================================

/**
 * Measure in-zone bandwidth (bytes/ms) by fetching a known static object a few
 * times and taking the best (least-noisy) sample. Used to subtract transfer
 * time so axis-2 isolates server processing from payload size.
 */
async function calibrateBandwidth(probeUrl: string, samples = 3): Promise<number> {
  let best = 0;
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const resp = await fetch(probeUrl, { method: 'GET', headers: authHeaders });
    const body = await resp.arrayBuffer();
    const ms = performance.now() - t0;
    if (ms > 0) best = Math.max(best, body.byteLength / ms);
  }
  return best;
}

// ===========================================================================
// SQLite persistence
// ===========================================================================

interface CellResult {
  cell: Cell;
  records: RequestRecord[];
  measureWallSecs: number;
  cold: { ran: boolean; coldMs: number | null; warmMedianMs: number | null; pass: boolean | null; ratio: number | null };
  oraclePass: boolean | null;
  oracleRan: boolean;
  bytesPerMs: number | null;
}

class ResultsDb {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(readFileSync(resolve(HERE, 'schema.sql'), 'utf8'));
  }

  writeCell(suiteId: string, apiUrl: string, gitSha: string | undefined, r: CellResult): string {
    const id = `${suiteId}:${r.cell.arm}:${r.cell.width}:${r.cell.cache}:c${r.cell.concurrency}:${r.cell.tier}`;
    const measured = r.records.filter((x) => x.phase === 'measure' && !x.error);
    const warmupDiscarded = r.records.filter((x) => x.phase === 'warmup').length;
    const errors = r.records.filter((x) => x.error).length;
    const latencies = measured.map((x) => x.latencyWallMs);
    const wallSecs = r.measureWallSecs;
    const achieved = achievedConcurrency(latencies, wallSecs);
    const throughput = wallSecs > 0 ? measured.length / wallSecs : 0;

    this.db
      .prepare(
        `INSERT OR REPLACE INTO runs (
           id, suite_id, created_at, tier, scale, arm, schema_width, cache_mode,
           target_concurrency, achieved_concurrency, throughput_rps, wall_secs,
           n_measured, n_warmup_discarded, n_errors,
           cold_protocol_ran, cold_ms, warm_median_ms, cold_assert_pass, cold_assert_ratio,
           oracle_ran, oracle_pass, bandwidth_bytes_per_ms, api_url, git_sha, status, notes
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id, suiteId, new Date().toISOString(), r.cell.tier, r.cell.scale, r.cell.arm,
        r.cell.width, r.cell.cache, r.cell.concurrency, achieved, throughput, wallSecs,
        measured.length, warmupDiscarded, errors,
        r.cold.ran ? 1 : 0, r.cold.coldMs, r.cold.warmMedianMs,
        r.cold.pass == null ? null : r.cold.pass ? 1 : 0, r.cold.ratio,
        r.oracleRan ? 1 : 0, r.oraclePass == null ? null : r.oraclePass ? 1 : 0,
        r.bytesPerMs, apiUrl, gitSha ?? null, 'completed', null,
      );

    // Per-query-type percentiles over the measured set.
    const byType = new Map<string, RequestRecord[]>();
    for (const rec of measured) {
      if (!byType.has(rec.queryType)) byType.set(rec.queryType, []);
      byType.get(rec.queryType)!.push(rec);
    }
    const pStmt = this.db.prepare(
      `INSERT OR REPLACE INTO percentiles (
         run_id, query_type, query_class, n,
         p50_ms, p95_ms, p99_ms, min_ms, max_ms,
         p50_db_ms, p95_db_ms, p99_db_ms, p50_deserialize_ms,
         p50_adjusted_ms, p95_adjusted_ms, p99_adjusted_ms, mean_payload_bytes
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const [qt, recs] of byType) {
      const wall = recs.map((x) => x.latencyWallMs);
      const dbms = recs.map((x) => x.dbQueryMs).filter((v): v is number => v != null);
      const deser = recs.map((x) => x.deserializeMs).filter((v): v is number => v != null);
      const adj = recs.map((x) => x.adjustedServerMs).filter((v): v is number => v != null);
      const bytes = recs.map((x) => x.payloadBytes).filter((v): v is number => v != null);
      pStmt.run(
        id, qt, recs[0].queryClass, recs.length,
        percentile(wall, 0.5), percentile(wall, 0.95), percentile(wall, 0.99),
        Math.min(...wall), Math.max(...wall),
        dbms.length ? percentile(dbms, 0.5) : null,
        dbms.length ? percentile(dbms, 0.95) : null,
        dbms.length ? percentile(dbms, 0.99) : null,
        deser.length ? percentile(deser, 0.5) : null,
        adj.length ? percentile(adj, 0.5) : null,
        adj.length ? percentile(adj, 0.95) : null,
        adj.length ? percentile(adj, 0.99) : null,
        bytes.length ? bytes.reduce((a, b) => a + b, 0) / bytes.length : null,
      );
    }

    // Raw request rows (all phases, including cold + discarded warmups).
    const rStmt = this.db.prepare(
      `INSERT INTO requests (
         run_id, seq, query_type, query_class, phase, status_code, error,
         latency_wall_ms, db_query_ms, deserialize_ms, payload_bytes, cache_header,
         transfer_ms, adjusted_server_ms
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const rec of r.records) {
      rStmt.run(
        id, rec.seq, rec.queryType, rec.queryClass, rec.phase, rec.statusCode,
        rec.error ? 1 : 0, rec.latencyWallMs, rec.dbQueryMs, rec.deserializeMs,
        rec.payloadBytes, rec.cacheHeader, rec.transferMs, rec.adjustedServerMs,
      );
    }
    return id;
  }

  close() {
    this.db.close();
  }
}

// ===========================================================================
// DoE cell planning (DESIGN.md → "Design of experiments")
// ===========================================================================

/** The single-store + composite arms that have a DB VM and run on axis 1. */
export const DEFAULT_ARMS = [
  'es', 'clickhouse', 'duckdb', 'postgres-json', 'hail-gcs',
  'tiered-cds', 'tiered-genebody',
  'gcs-cache-mem', 'gcs-cache-file', 'gcs-cache-lazy',
];

/**
 * Expand options into the ordered list of axis-1 cells, honoring the DoE:
 *   - subset/smoke: full factorial of arms × widths × caches × concurrencies
 *     (this is where width×cache×backend interactions are surfaced).
 *   - full: headline = minimal×off; targeted = minimal×on (all arms) and
 *     full-width×off for es/postgres only. Callers narrow `widths`/`caches`/`arms`.
 * The cold protocol fires once per (arm,width,cache) — attached to the lowest
 * (typically 1) concurrency cell.
 */
export function planCells(opts: RunnerOptions): Cell[] {
  const cells: Cell[] = [];
  const concs = [...opts.concurrencies].sort((a, b) => a - b);
  for (const arm of opts.arms) {
    for (const width of opts.widths) {
      for (const cache of opts.caches) {
        concs.forEach((concurrency, i) => {
          cells.push({
            tier: 'axis1', scale: opts.scale, arm, width, cache, concurrency,
            coldProtocol: i === 0, // first (lowest) concurrency carries the cold protocol
          });
        });
      }
    }
  }
  return cells;
}

/** Default DoE for the `full` headline + targeted cells (DESIGN DoE table). */
export function fullScaleCells(opts: RunnerOptions): Cell[] {
  const headline = planCells({ ...opts, widths: ['browser-minimal'], caches: ['off'] });
  const cacheCeiling = planCells({ ...opts, widths: ['browser-minimal'], caches: ['on'] });
  const widthPenalty = planCells({
    ...opts,
    arms: opts.arms.filter((a) => a === 'es' || a === 'postgres-json'),
    widths: ['full'],
    caches: ['off'],
  });
  return [...headline, ...cacheCeiling, ...widthPenalty];
}

// ===========================================================================
// Cell execution
// ===========================================================================

async function runCell(
  opts: RunnerOptions,
  cell: Cell,
  seq: QueryInstance[],
  cold: ColdProtocol,
  bytesPerMs: number | null,
): Promise<CellResult> {
  console.log(
    `\n▶ cell arm=${cell.arm} width=${cell.width} cache=${cell.cache} ` +
      `conc=${cell.concurrency} tier=${cell.tier}`,
  );

  const records: RequestRecord[] = [];
  const coldAudit = {
    ran: false,
    coldMs: null as number | null,
    warmMedianMs: null as number | null,
    pass: null as boolean | null,
    ratio: null as number | null,
  };

  // --- Cold protocol + assertion (once per arm/width/cache) ----------------
  if (cell.coldProtocol && cell.tier === 'axis1') {
    const cleared = await cold.clear(cell.arm, cell.scale);
    coldAudit.ran = cleared;
    // Probe with the first cacheable/representative query so cold vs warm is
    // apples-to-apples. Cold cache is bypassed for non-gcs-cache arms (?no_cache
    // measures the DB itself, which is exactly what the OS-cache cold protocol
    // targets). For gcs-cache the cache IS the SUT, so keep cache on.
    const probeCache: CacheMode = cell.arm.startsWith('gcs-cache') ? 'on' : 'off';
    const probe = seq[0];
    const coldRec = await executeRequest(opts.apiUrl, probe, probeCache, -1, 'cold', bytesPerMs);
    records.push(coldRec);
    coldAudit.coldMs = coldRec.latencyWallMs;
    const warmLat: number[] = [];
    for (let i = 0; i < opts.coldWarmProbes; i++) {
      const w = await executeRequest(opts.apiUrl, probe, probeCache, -2 - i, 'warmup', bytesPerMs);
      records.push(w);
      warmLat.push(w.latencyWallMs);
    }
    const warmMedian = percentile(warmLat, 0.5);
    coldAudit.warmMedianMs = warmMedian;
    coldAudit.ratio = warmMedian > 0 ? coldRec.latencyWallMs / warmMedian : null;
    if (cleared && warmMedian > 0) {
      coldAudit.pass = coldRec.latencyWallMs > warmMedian * opts.coldAssertRatio;
      if (!coldAudit.pass) {
        console.warn(
          `  ⚠ COLD CACHE PROTOCOL FAILED to evict DB/OS caches: ` +
            `cold=${coldRec.latencyWallMs.toFixed(1)}ms !> warm_median=${warmMedian.toFixed(1)}ms ` +
            `× ${opts.coldAssertRatio} (ratio=${coldAudit.ratio?.toFixed(2)})`,
        );
      } else {
        console.log(
          `  ✓ cold protocol verified: cold=${coldRec.latencyWallMs.toFixed(1)}ms > ` +
            `warm=${warmMedian.toFixed(1)}ms (ratio=${coldAudit.ratio?.toFixed(2)})`,
        );
      }
    } else {
      console.log('  [cold] assertion skipped (no clear issued — dry-run/GCS arm)');
    }
  }

  // --- Warm concurrency sweep ----------------------------------------------
  const total = opts.warmupCount + opts.measureCount;
  const sweep = await runConcurrencySweep(
    opts.apiUrl, seq, cell.cache, cell.concurrency, opts.warmupCount, total, bytesPerMs,
  );
  records.push(...sweep.records);

  const measured = sweep.records.filter((x) => x.phase === 'measure' && !x.error);
  const achieved = achievedConcurrency(measured.map((x) => x.latencyWallMs), sweep.measureWallSecs);
  console.log(
    `  measured n=${measured.length} achieved_concurrency=${achieved.toFixed(2)} ` +
      `(target=${cell.concurrency}) p50=${percentile(measured.map((x) => x.latencyWallMs), 0.5).toFixed(1)}ms`,
  );

  return {
    cell,
    records,
    measureWallSecs: sweep.measureWallSecs,
    cold: coldAudit,
    oraclePass: null,
    oracleRan: false,
    bytesPerMs,
  };
}

// ===========================================================================
// Orchestration
// ===========================================================================

export async function runSuite(opts: RunnerOptions): Promise<{ suiteId: string; cells: number }> {
  const suiteId = randomUUID().slice(0, 8);
  console.log(`\n=== gnomad-bench runner — suite ${suiteId} ===`);
  console.log(`scale=${opts.scale} api=${opts.apiUrl} db=${opts.dbPath}`);
  console.log(`arms=${opts.arms.join(',')} widths=${opts.widths.join(',')} caches=${opts.caches.join(',')}`);
  console.log(`concurrencies=${opts.concurrencies.join(',')} execute=${opts.execute} axis2=${opts.axis2}`);

  // Apply the identity-token auth header (if any) to all fetches for this suite.
  authHeaders = opts.authToken ? { Authorization: `Bearer ${opts.authToken}` } : {};
  if (opts.authToken) console.log(`auth=bearer (token len=${opts.authToken.length})`);

  const wl = loadWorkload(opts.scale);
  const seq = buildSequence(wl, opts.warmupCount + opts.measureCount);
  const db = new ResultsDb(opts.dbPath);
  const cold: ColdProtocol = opts.coldResetUrl
    ? new HttpResetColdProtocol(opts.coldResetUrl)
    : new SshColdProtocol(opts.execute);

  // axis-2 bandwidth calibration (only when an axis-2 run is requested).
  let bytesPerMs: number | null = null;
  if (opts.axis2 && opts.bandwidthProbeUrl) {
    bytesPerMs = await calibrateBandwidth(opts.bandwidthProbeUrl);
    console.log(`axis-2 bandwidth calibrated: ${bytesPerMs.toFixed(3)} bytes/ms`);
  }

  // --- Axis 1 ---------------------------------------------------------------
  const cells = opts.scale === 'full' ? fullScaleCells(opts) : planCells(opts);
  let nWritten = 0;
  let lastArm = '';
  for (const cell of cells) {
    // Re-run the equivalence oracle once per arm before its first cell.
    let oracleRan = false;
    let oraclePass: boolean | null = null;
    if (opts.oracle && cell.arm !== lastArm) {
      const res = runOracle(cell.arm, opts.execute, {
        BENCH_ARM: cell.arm,
        BENCH_SCALE: cell.scale,
        BENCH_API_URL: opts.apiUrl,
      });
      oracleRan = res != null;
      oraclePass = res;
      if (res === false) {
        console.error(`  ✗ ORACLE FAILED for ${cell.arm} — halting (results would be invalid).`);
        db.close();
        throw new Error(`equivalence oracle failed for arm ${cell.arm}`);
      }
      lastArm = cell.arm;
    }
    const result = await runCell(opts, cell, seq, cold, null);
    result.oracleRan = oracleRan;
    result.oraclePass = oraclePass;
    db.writeCell(suiteId, opts.apiUrl, opts.gitSha, result);
    nWritten += 1;
  }

  // --- Axis 2 (live prod, transfer-subtracted, low concurrency only) --------
  if (opts.axis2 && opts.prodUrl) {
    console.log(`\n=== Axis 2 (live prod, non-impacting) — concurrencies ${opts.axis2Concurrencies.join(',')} ===`);
    for (const arm of ['prod', 'rust-stack']) {
      const target = arm === 'prod' ? opts.prodUrl : opts.apiUrl;
      for (const concurrency of opts.axis2Concurrencies) {
        const cell: Cell = {
          tier: 'axis2', scale: opts.scale, arm, width: 'browser-minimal',
          cache: 'on', concurrency, coldProtocol: false,
        };
        const sweep = await runConcurrencySweep(
          target, seq, 'on', concurrency, opts.warmupCount, opts.warmupCount + opts.measureCount, bytesPerMs,
        );
        const result: CellResult = {
          cell, records: sweep.records, measureWallSecs: sweep.measureWallSecs,
          cold: { ran: false, coldMs: null, warmMedianMs: null, pass: null, ratio: null },
          oraclePass: null, oracleRan: false, bytesPerMs,
        };
        db.writeCell(suiteId, target, opts.gitSha, result);
        nWritten += 1;
      }
    }
  }

  // Close the main writer before axis 3 — its Playwright driver opens its own
  // connection on the same (WAL) results DB (benchmark/playwright.ts).
  db.close();

  // --- Axis 3 (browser-direct, client-wasm) — Phase 7 -----------------------
  if (opts.axis3) {
    // Real Playwright source only under --execute (and only with the bucket layout
    // supplied). Otherwise dry-run: the driver prints the plan and writes nothing,
    // mirroring how the cold protocol prints SSH without --execute.
    let source: MetricSource | null = null;
    if (opts.execute) {
      if (!opts.axis3HarnessUrl || !opts.axis3CacheBaseUrl || !opts.axis3ParquetUrl) {
        throw new Error(
          'axis-3 --execute needs --axis3-harness-url, --axis3-cache-base-url and --axis3-parquet-url',
        );
      }
      const cfg: Axis3BucketConfig = {
        harnessUrl: opts.axis3HarnessUrl,
        cacheBaseUrl: opts.axis3CacheBaseUrl,
        parquetUrl: opts.axis3ParquetUrl,
        duckdbModuleUrl: opts.axis3DuckdbUrl,
      };
      source = new BrowserMetricSource(cfg);
    }
    const axis3 = await runClientWasmSuite({
      dbPath: opts.dbPath,
      suiteId,
      scale: opts.scale,
      width: 'browser-minimal',
      warmupCount: opts.warmupCount,
      measureCount: opts.measureCount,
      source,
      apiUrl: opts.axis3HarnessUrl,
      gitSha: opts.gitSha,
    });
    nWritten += axis3.cells;
  }

  console.log(`\n=== suite ${suiteId} complete: ${nWritten} cells written to ${opts.dbPath} ===`);
  return { suiteId, cells: nWritten };
}

// ===========================================================================
// CLI
// ===========================================================================

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}
function gitSha(): string | undefined {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: REPO }).toString().trim();
  } catch {
    return undefined;
  }
}

/**
 * Resolve the Cloud Run identity token for a private API. Priority:
 *   1. `--auth-token <tok>` (explicit; also accepts `$BENCH_AUTH_TOKEN`)
 *   2. `--auth-gcloud` → `gcloud auth print-identity-token` (the same token the
 *      manual `curl -H "Authorization: Bearer $(…)"` smoke check used)
 * Returns undefined for an unauthenticated (local/mock) target.
 */
function resolveAuthToken(): string | undefined {
  const explicit = arg('auth-token') ?? process.env.BENCH_AUTH_TOKEN;
  if (explicit) return explicit.trim();
  if (flag('auth-gcloud')) {
    try {
      return execSync('gcloud auth print-identity-token').toString().trim();
    } catch (e) {
      throw new Error(
        `--auth-gcloud: \`gcloud auth print-identity-token\` failed (${e instanceof Error ? e.message : e}). ` +
          'Run `gcloud auth login` or pass --auth-token explicitly.',
      );
    }
  }
  return undefined;
}

export function parseArgs(): RunnerOptions {
  const scale = (arg('scale', 'subset') as Scale);
  if (!['smoke', 'subset', 'full'].includes(scale)) {
    throw new Error(`--scale must be smoke|subset|full (got ${scale})`);
  }
  if (scale === 'full' && !flag('i-understand-full-cost')) {
    throw new Error(
      'Refusing --scale full without --i-understand-full-cost (the headline publication run is the major spend; ' +
        'subset validation must be green first — see docs/phase5-runner.md).',
    );
  }
  const csv = (s: string | undefined, d: string[]): string[] =>
    s ? s.split(',').map((x) => x.trim()).filter(Boolean) : d;

  return {
    scale,
    apiUrl: arg('api', 'http://localhost:8000')!,
    dbPath: arg('db', resolve(REPO, 'results', 'bench.sqlite'))!,
    arms: csv(arg('arms'), DEFAULT_ARMS),
    widths: csv(arg('widths'), ['browser-minimal', 'full']) as Width[],
    caches: csv(arg('caches'), ['off', 'on']) as CacheMode[],
    concurrencies: csv(arg('concurrency'), ['1', '10', '50', '100', '250']).map(Number),
    warmupCount: Number(arg('warmup', '10')),
    measureCount: Number(arg('measure', '100')),
    coldWarmProbes: Number(arg('cold-warm-probes', '10')),
    coldAssertRatio: Number(arg('cold-ratio', '1.2')),
    execute: flag('execute'),
    axis2: flag('axis2'),
    axis2Concurrencies: csv(arg('axis2-concurrency'), ['1', '3', '5']).map(Number),
    prodUrl: arg('prod-url'),
    bandwidthProbeUrl: arg('bandwidth-url'),
    oracle: !flag('no-oracle'),
    coldResetUrl: arg('cold-reset-url'),
    gitSha: gitSha(),
    authToken: resolveAuthToken(),
    axis3: flag('axis3'),
    axis3HarnessUrl: arg('axis3-harness-url'),
    axis3CacheBaseUrl: arg('axis3-cache-base-url'),
    axis3ParquetUrl: arg('axis3-parquet-url'),
    axis3DuckdbUrl: arg('axis3-duckdb-url'),
  };
}

function isMain(): boolean {
  const entry = process.argv[1];
  return !!entry && import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
  (async () => {
    try {
      await runSuite(parseArgs());
    } catch (e) {
      console.error('runner failed:', e instanceof Error ? e.message : e);
      process.exit(1);
    }
  })();
}
