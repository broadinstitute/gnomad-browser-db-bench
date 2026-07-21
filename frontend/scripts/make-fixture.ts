#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Synthetic fixture generator (build-first validation — NO real data/infra).
 *
 * Applies the REAL Phase-5 `benchmark/schema.sql` to a throwaway SQLite file and
 * populates it with a small, deterministic DoE: a handful of axis-1 arms across
 * a concurrency sweep, axis-2 (prod / rust-stack), and axis-3 (client-wasm) rows
 * with the rtt/wasm columns, plus `arm_footprints`. Deterministic (seeded LCG,
 * no Math.random) so the dashboard and selftest are reproducible.
 *
 * Outputs:
 *   - src/fixtures/bench.sqlite   (gitignored) — the fixture store
 *   - src/fixtures/sample.json    (committed)  — exported snapshot the dashboard
 *                                                 falls back to when no live
 *                                                 export is present
 *
 *   node --experimental-strip-types scripts/make-fixture.ts
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBenchmarkData } from './export-results.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA = resolve(HERE, '..', '..', 'benchmark', 'schema.sql');

// Deterministic pseudo-random in [0,1) — seeded LCG (no Math.random).
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

interface Insert {
  runId: string;
  tier: 'axis1' | 'axis2' | 'client-wasm';
  arm: string;
  width: 'full' | 'browser-minimal';
  cache: 'off' | 'on';
  conc: number;
  /** base wall ms per query type → drives the synthetic latency cloud */
  base: Record<string, number>;
  cold?: { coldMs: number; warmMedian: number };
  wasm?: boolean;
}

const QUERY_TYPES: Array<{ t: string; cls: 'cacheable' | 'uncacheable' }> = [
  { t: 'gene-view', cls: 'cacheable' },
  { t: 'region-100kb', cls: 'uncacheable' },
  { t: 'variant-by-id', cls: 'uncacheable' },
  { t: 'search', cls: 'uncacheable' },
];

const MEASURE = 40;
const WARMUP = 10;

/** Populate `db` with the deterministic fixture. Exported for the selftest. */
export function buildFixture(db: DatabaseSync, suiteId = 'fixture0'): void {
  db.exec(readFileSync(SCHEMA, 'utf8'));

  const rng = lcg(0xc0ffee);
  const createdAt = '2026-06-18T00:00:00.000Z';

  // arm → per-query-type base wall latency (ms). gcs-cache-mem: gene-view O(1)
  // fast, but the tail falls back to the hail-gcs baseline (NOT a DB win).
  const baseFor = (arm: string): Record<string, number> => {
    const tail = { 'region-100kb': 120, 'variant-by-id': 90, search: 80 }; // hail-gcs-ish tail
    switch (arm) {
      case 'es':
        return { 'gene-view': 45, 'region-100kb': 60, 'variant-by-id': 18, search: 22 };
      case 'postgres':
        return { 'gene-view': 30, 'region-100kb': 40, 'variant-by-id': 9, search: 14 };
      case 'duckdb':
        return { 'gene-view': 22, 'region-100kb': 28, 'variant-by-id': 12, search: 16 };
      case 'hail-gcs':
        return { 'gene-view': 140, ...tail };
      case 'gcs-cache-mem':
        return { 'gene-view': 3, ...tail }; // cacheable O(1); uncacheable == hail-gcs
      default:
        return { 'gene-view': 40, 'region-100kb': 50, 'variant-by-id': 15, search: 18 };
    }
  };

  const inserts: Insert[] = [];
  const axis1Arms = ['es', 'postgres', 'duckdb', 'hail-gcs', 'gcs-cache-mem'];
  const concs = [1, 10, 50];
  for (const arm of axis1Arms) {
    for (const conc of concs) {
      inserts.push({
        runId: `${suiteId}:${arm}:bm:off:c${conc}:axis1`,
        tier: 'axis1',
        arm,
        width: 'browser-minimal',
        cache: 'off',
        conc,
        base: baseFor(arm),
        cold:
          conc === 1
            ? { coldMs: baseFor(arm)['gene-view'] * 4 + 30, warmMedian: baseFor(arm)['gene-view'] }
            : undefined,
      });
    }
  }
  // width penalty cell: es full-width (heavier gene-view) at conc 1
  inserts.push({
    runId: `${suiteId}:es:full:off:c1:axis1`,
    tier: 'axis1',
    arm: 'es',
    width: 'full',
    cache: 'off',
    conc: 1,
    base: { 'gene-view': 95, 'region-100kb': 130, 'variant-by-id': 28, search: 40 },
    cold: { coldMs: 95 * 4, warmMedian: 95 },
  });
  // axis-2 (live prod vs rust-stack) at low concurrency
  for (const arm of ['prod', 'rust-stack']) {
    for (const conc of [1, 3]) {
      inserts.push({
        runId: `${suiteId}:${arm}:bm:on:c${conc}:axis2`,
        tier: 'axis2',
        arm,
        width: 'browser-minimal',
        cache: 'on',
        conc,
        base:
          arm === 'prod'
            ? { 'gene-view': 210, 'region-100kb': 240, 'variant-by-id': 70, search: 110 }
            : { 'gene-view': 55, 'region-100kb': 70, 'variant-by-id': 20, search: 30 },
      });
    }
  }
  // axis-3 (client-wasm)
  inserts.push({
    runId: `${suiteId}:wasm-gcs-cached:bm:on:c1:client-wasm`,
    tier: 'client-wasm',
    arm: 'wasm-gcs-cached',
    width: 'browser-minimal',
    cache: 'on',
    conc: 1,
    base: { 'gene-view': 60 },
    wasm: true,
  });
  inserts.push({
    runId: `${suiteId}:wasm-gcs-duckdb:bm:on:c1:client-wasm`,
    tier: 'client-wasm',
    arm: 'wasm-gcs-duckdb',
    width: 'browser-minimal',
    cache: 'on',
    conc: 1,
    base: { 'gene-view': 95, 'region-100kb': 140 },
    wasm: true,
  });

  const runStmt = db.prepare(
    `INSERT INTO runs (
       id, suite_id, created_at, tier, scale, arm, schema_width, cache_mode,
       target_concurrency, achieved_concurrency, throughput_rps, wall_secs,
       n_measured, n_warmup_discarded, n_errors,
       cold_protocol_ran, cold_ms, warm_median_ms, cold_assert_pass, cold_assert_ratio,
       oracle_ran, oracle_pass, bandwidth_bytes_per_ms, api_url, git_sha, status, notes
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const reqStmt = db.prepare(
    `INSERT INTO requests (
       run_id, seq, query_type, query_class, phase, status_code, error,
       latency_wall_ms, db_query_ms, deserialize_ms, payload_bytes, cache_header,
       transfer_ms, adjusted_server_ms, rtt_count, network_rtt_ms, wasm_decode_ms, wasm_init_ms
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );

  for (const ins of inserts) {
    const types = QUERY_TYPES.filter((q) => ins.base[q.t] != null);
    let seq = 0;
    let sumLat = 0;
    const allLat: number[] = [];
    // Buffer request rows; the runs parent must be INSERTed before its children
    // (FK constraint, PRAGMA foreign_keys=ON).
    const reqRows: Array<Array<string | number | null>> = [];
    for (const q of types) {
      const base = ins.base[q.t];
      // concurrency inflates latency mildly (queueing) for server arms.
      const concFactor = ins.tier === 'axis1' ? 1 + (ins.conc - 1) * 0.012 : 1;
      for (let i = 0; i < MEASURE; i++) {
        const jitter = 0.8 + rng() * 0.7; // 0.8–1.5×
        const wall = base * concFactor * jitter;
        allLat.push(wall);
        sumLat += wall;
        // split timing: db is the bulk, deserialize small (server arms only)
        const dbMs = ins.wasm ? null : wall * 0.65;
        const deserMs = ins.wasm ? null : wall * 0.12;
        const payload = q.t === 'gene-view' ? 1_200_000 : q.t === 'region-100kb' ? 320_000 : 4_000;
        // axis-2 transfer subtraction
        const bandwidth = ins.tier === 'axis2' ? 8000 : null; // bytes/ms
        const transfer = bandwidth ? payload / bandwidth : null;
        const adjusted = transfer != null ? Math.max(0, wall - transfer) : null;
        // axis-3 decomposition
        const rttCount = ins.wasm ? (ins.arm === 'wasm-gcs-cached' ? 1 : 4) : null;
        const netRtt = ins.wasm ? wall * 0.7 : null;
        const decode = ins.wasm ? wall * 0.3 : null;
        const wasmInit = ins.wasm ? (ins.arm === 'wasm-gcs-duckdb' ? 420 : 0) : null;
        reqRows.push([
          ins.runId, seq++, q.t, q.cls, 'measure', 200, 0,
          wall, dbMs, deserMs, payload, ins.cache === 'off' ? 'bypass' : 'moka-hit',
          transfer, adjusted, rttCount, netRtt, decode, wasmInit,
        ]);
      }
      // a few discarded warmups
      for (let i = 0; i < WARMUP; i++) {
        reqRows.push([
          ins.runId, seq++, q.t, q.cls, 'warmup', 200, 0,
          base * 1.6, null, null, 4_000, ins.cache === 'off' ? 'bypass' : 'moka-hit',
          null, null, null, null, null, null,
        ]);
      }
    }
    const wallSecs = ins.conc > 0 ? sumLat / 1000 / ins.conc : 0;
    const achieved = wallSecs > 0 ? sumLat / 1000 / wallSecs : 0;
    const throughput = wallSecs > 0 ? allLat.length / wallSecs : 0;
    runStmt.run(
      ins.runId, suiteId, createdAt, ins.tier, 'subset', ins.arm, ins.width, ins.cache,
      ins.conc, achieved, throughput, wallSecs,
      allLat.length, WARMUP * types.length, 0,
      ins.cold ? 1 : 0, ins.cold?.coldMs ?? null, ins.cold?.warmMedian ?? null,
      ins.cold ? (ins.cold.coldMs > ins.cold.warmMedian * 1.2 ? 1 : 0) : null,
      ins.cold ? ins.cold.coldMs / ins.cold.warmMedian : null,
      ins.tier === 'axis1' ? 1 : 0, ins.tier === 'axis1' ? 1 : null,
      ins.tier === 'axis2' ? 8000 : null, `http://localhost:8000`, 'fixture', 'completed', null,
    );
    for (const row of reqRows) reqStmt.run(...row);
  }

  // disk/cost footprints (subset scale, browser-minimal) — representative,
  // is_estimate=1 to mark them as Phase-0-style projections, not measured.
  const fpStmt = db.prepare(
    `INSERT INTO arm_footprints (
       arm, scale, schema_width, measured_at, is_estimate,
       disk_bytes, ram_bytes, ingest_secs, n_variants, cache_blob_count,
       vm_type, monthly_cost_usd, notes
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const GB = 1024 ** 3;
  const fps: Array<[string, number, number | null, number, number | null, string, number, string]> = [
    ['es', 1.8 * GB, 1.0 * GB, 900, null, 'n2-standard-16', 520, 'LZ4 _source; shards=vCPU'],
    ['postgres', 2.4 * GB, 0.8 * GB, 1500, null, 'n2-standard-16', 540, 'JSONB TOAST'],
    ['duckdb', 0.5 * GB, 0.2 * GB, 600, null, 'n2-standard-16', 360, 'Parquet ZSTD'],
    ['hail-gcs', 0, 0.1 * GB, 0, null, '— ($0 compute)', 12, 'zero-ingest; GCS storage only'],
    ['gcs-cache-mem', 0.06 * GB, 0.06 * GB, 300, 1200, 'n2-highmem-16', 410, 'gene blobs in RAM'],
  ];
  for (const [arm, disk, ram, ingest, blobs, vm, cost, notes] of fps) {
    fpStmt.run(arm, 'subset', 'browser-minimal', null, 1, disk, ram, ingest, 4_800_000, blobs, vm, cost, notes);
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  return !!entry && import.meta.url === new URL(`file://${entry}`).href;
}

if (isMain()) {
  const dir = resolve(HERE, '..', 'src', 'fixtures');
  mkdirSync(dir, { recursive: true });
  const dbPath = resolve(dir, 'bench.sqlite');
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  buildFixture(db);
  // Keep committed fixture metadata machine-independent and byte-reproducible.
  // This URI is a label, not a real benchmark results path.
  const data = buildBenchmarkData(
    db,
    'synthetic://frontend-fixture',
    '2026-06-18T00:00:00.000Z',
  );
  db.close();
  const samplePath = resolve(dir, 'sample.json');
  writeFileSync(samplePath, JSON.stringify(data, null, 2));
  console.log(`fixture → ${dbPath}\nsample  → ${samplePath} (${data.runs.length} runs)`);
}
