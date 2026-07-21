#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * SQLite → JSON exporter (the bridge from the Phase-5 results store to the
 * Phase-6 dashboard).
 *
 * The dashboard is a static browser app and cannot open SQLite directly, so this
 * node script reads `benchmark/bench.sqlite` (the durable cross-phase contract)
 * with the built-in `node:sqlite` driver — NO native deps — and writes a single
 * `benchmark-data.json` snapshot the dashboard fetches.
 *
 * All aggregation lives HERE, computed from the raw `requests` rows with the
 * SAME nearest-rank percentile the runner uses, so the dashboard never
 * re-aggregates and "on-screen number == DB value" is a property of this file
 * (pinned by scripts/selftest.ts).
 *
 *   node --experimental-strip-types scripts/export-results.ts \
 *     --db ../benchmark/results/bench.sqlite --out public/benchmark-data.json
 */
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BenchmarkData,
  Footprint,
  LatencyBox,
  RunRow,
} from '../src/data/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

// --- coercion helpers (node:sqlite returns INTEGER as number|bigint) ---------
const num = (v: unknown): number | null =>
  v == null ? null : typeof v === 'bigint' ? Number(v) : (v as number);
const reqNum = (v: unknown): number => num(v) ?? 0;
const str = (v: unknown): string | null => (v == null ? null : String(v));
const bool = (v: unknown): boolean => reqNum(v) !== 0;
const boolN = (v: unknown): boolean | null => (v == null ? null : reqNum(v) !== 0);

/**
 * Nearest-rank percentile — byte-identical to benchmark/run.ts `percentile`
 * (rank = ceil(p*n), index = rank-1). Keeping the formula in lockstep is what
 * makes the exported numbers reconcile with the runner's own `percentiles` rows.
 */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

const mean = (vs: number[]): number | null =>
  vs.length === 0 ? null : vs.reduce((a, b) => a + b, 0) / vs.length;

interface RawRequest {
  run_id: string;
  query_type: string;
  query_class: string;
  phase: string;
  error: number;
  latency_wall_ms: number | null;
  db_query_ms: number | null;
  deserialize_ms: number | null;
  payload_bytes: number | null;
  adjusted_server_ms: number | null;
  rtt_count: number | null;
  network_rtt_ms: number | null;
  wasm_decode_ms: number | null;
  wasm_init_ms: number | null;
}

/** Build the full dashboard snapshot from an open results DB. Pure (no I/O out). */
export function buildBenchmarkData(
  db: DatabaseSync,
  dbPath: string,
  exportedAt = new Date().toISOString(),
): BenchmarkData {
  // 1) raw measured requests, grouped per run for overall + per (run,type) boxes.
  const requests = db
    .prepare(
      `SELECT run_id, query_type, query_class, phase, error,
              latency_wall_ms, db_query_ms, deserialize_ms, payload_bytes,
              adjusted_server_ms, rtt_count, network_rtt_ms, wasm_decode_ms, wasm_init_ms
         FROM requests
        WHERE phase = 'measure' AND error = 0`,
    )
    .all() as unknown as RawRequest[];

  const overallByRun = new Map<string, number[]>();
  const boxKeyed = new Map<string, RawRequest[]>(); // key = run_id  query_type
  for (const r of requests) {
    const lat = num(r.latency_wall_ms);
    if (lat != null) {
      const o = overallByRun.get(r.run_id);
      if (o) o.push(lat);
      else overallByRun.set(r.run_id, [lat]);
    }
    const key = `${r.run_id}${r.query_type}`;
    const arr = boxKeyed.get(key);
    if (arr) arr.push(r);
    else boxKeyed.set(key, [r]);
  }

  const latency: LatencyBox[] = [];
  for (const [, rows] of boxKeyed) {
    const wall = rows.map((x) => num(x.latency_wall_ms)).filter((v): v is number => v != null);
    if (wall.length === 0) continue;
    const dbms = rows.map((x) => num(x.db_query_ms)).filter((v): v is number => v != null);
    const deser = rows.map((x) => num(x.deserialize_ms)).filter((v): v is number => v != null);
    const adj = rows.map((x) => num(x.adjusted_server_ms)).filter((v): v is number => v != null);
    const bytes = rows.map((x) => num(x.payload_bytes)).filter((v): v is number => v != null);
    const rtt = rows.map((x) => num(x.rtt_count)).filter((v): v is number => v != null);
    const net = rows.map((x) => num(x.network_rtt_ms)).filter((v): v is number => v != null);
    const dec = rows.map((x) => num(x.wasm_decode_ms)).filter((v): v is number => v != null);
    const init = rows.map((x) => num(x.wasm_init_ms)).filter((v): v is number => v != null);
    latency.push({
      runId: rows[0].run_id,
      queryType: rows[0].query_type,
      queryClass: (rows[0].query_class as LatencyBox['queryClass']) ?? 'uncacheable',
      n: wall.length,
      min: percentile(wall, 0),
      p25: percentile(wall, 0.25),
      p50: percentile(wall, 0.5),
      p75: percentile(wall, 0.75),
      p95: percentile(wall, 0.95),
      p99: percentile(wall, 0.99),
      max: Math.max(...wall),
      dbP50: dbms.length ? percentile(dbms, 0.5) : null,
      deserializeP50: deser.length ? percentile(deser, 0.5) : null,
      adjustedP50: adj.length ? percentile(adj, 0.5) : null,
      meanPayloadBytes: mean(bytes),
      rttCountP50: rtt.length ? percentile(rtt, 0.5) : null,
      networkRttP50: net.length ? percentile(net, 0.5) : null,
      wasmDecodeP50: dec.length ? percentile(dec, 0.5) : null,
      wasmInitP50: init.length ? percentile(init, 0.5) : null,
    });
  }

  // 2) runs, enriched with exporter-computed overall percentiles.
  const runRows = db.prepare(`SELECT * FROM runs`).all() as unknown as Record<string, unknown>[];
  const runs: RunRow[] = runRows.map((r) => {
    const id = String(r.id);
    const o = overallByRun.get(id) ?? [];
    return {
      id,
      suiteId: String(r.suite_id),
      createdAt: String(r.created_at),
      tier: r.tier as RunRow['tier'],
      scale: r.scale as RunRow['scale'],
      arm: String(r.arm),
      schemaWidth: r.schema_width as RunRow['schemaWidth'],
      cacheMode: r.cache_mode as RunRow['cacheMode'],
      targetConcurrency: reqNum(r.target_concurrency),
      achievedConcurrency: num(r.achieved_concurrency),
      throughputRps: num(r.throughput_rps),
      wallSecs: num(r.wall_secs),
      nMeasured: reqNum(r.n_measured),
      nWarmupDiscarded: reqNum(r.n_warmup_discarded),
      nErrors: reqNum(r.n_errors),
      coldProtocolRan: bool(r.cold_protocol_ran),
      coldMs: num(r.cold_ms),
      warmMedianMs: num(r.warm_median_ms),
      coldAssertPass: boolN(r.cold_assert_pass),
      coldAssertRatio: num(r.cold_assert_ratio),
      oracleRan: bool(r.oracle_ran),
      oraclePass: boolN(r.oracle_pass),
      bandwidthBytesPerMs: num(r.bandwidth_bytes_per_ms),
      apiUrl: str(r.api_url),
      gitSha: str(r.git_sha),
      status: String(r.status),
      notes: str(r.notes),
      overallP50Ms: o.length ? percentile(o, 0.5) : null,
      overallP95Ms: o.length ? percentile(o, 0.95) : null,
      overallP99Ms: o.length ? percentile(o, 0.99) : null,
    };
  });

  // 3) disk/cost footprints (may be empty until Phase 4's final pass runs).
  let footprints: Footprint[] = [];
  if (hasTable(db, 'arm_footprints')) {
    const fr = db.prepare(`SELECT * FROM arm_footprints`).all() as unknown as Record<string, unknown>[];
    footprints = fr.map((x) => ({
      arm: String(x.arm),
      scale: x.scale as Footprint['scale'],
      schemaWidth: x.schema_width as Footprint['schemaWidth'],
      measuredAt: str(x.measured_at),
      isEstimate: bool(x.is_estimate),
      diskBytes: num(x.disk_bytes),
      ramBytes: num(x.ram_bytes),
      ingestSecs: num(x.ingest_secs),
      nVariants: num(x.n_variants),
      cacheBlobCount: num(x.cache_blob_count),
      vmType: str(x.vm_type),
      monthlyCostUsd: num(x.monthly_cost_usd),
      notes: str(x.notes),
    }));
  }

  return {
    exportedAt,
    dbPath,
    runs,
    latency,
    footprints,
  };
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
    .get(name);
  return !!row;
}

// --- CLI ---------------------------------------------------------------------
function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

function isMain(): boolean {
  const entry = process.argv[1];
  return !!entry && import.meta.url === new URL(`file://${entry}`).href;
}

if (isMain()) {
  const dbPath = resolve(arg('db', resolve(HERE, '..', '..', 'benchmark', 'results', 'bench.sqlite'))!);
  const outPath = resolve(arg('out', resolve(HERE, '..', 'public', 'benchmark-data.json'))!);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const data = buildBenchmarkData(db, dbPath);
  db.close();
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(data, null, 2));
  console.log(
    `exported ${data.runs.length} runs, ${data.latency.length} latency boxes, ` +
      `${data.footprints.length} footprints → ${outPath}`,
  );
}
