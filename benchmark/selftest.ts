#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * gnomad-bench — Phase 5 runner self-test (synthetic-fixture validation).
 *
 * Build-first acceptance: every check the briefing lists is exercised here
 * against the local mock API (mockapi.ts) + a throwaway SQLite file — NO real
 * data, NO cloud, NO timed infra. Exits non-zero on the first failed assertion.
 *
 *   node --experimental-strip-types benchmark/selftest.ts
 *   (or: npm run selftest)
 *
 * Covers:
 *   1. percentile / parseServerTiming / achievedConcurrency / transferMs math
 *   2. buildSequence weighted apportionment
 *   3. cold protocol verifiably clears caches (cold > warm) and the assertion records
 *   4. warmup-discard (n_warmup_discarded correct; measure excludes warmups)
 *   5. ?no_cache injected for cache-off cells (x-cache == 'bypass'); 'moka-hit' on cache-on
 *   6. achieved concurrency ≈ target
 *   7. p50 ≤ p95 ≤ p99 and split-timing (db/deserialize) recorded
 *   8. axis-2 transfer-time subtraction (adjusted_server_ms < latency_wall_ms; bandwidth set)
 *   9. results land in the SQLite schema (runs/percentiles/requests populated)
 */

import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { startMockApi } from './mockapi.ts';
import {
  percentile,
  parseServerTiming,
  achievedConcurrency,
  transferMs,
  buildSequence,
  planCells,
  runSuite,
  type RunnerOptions,
} from './run.ts';

let failures = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function approx(a: number, b: number, tol: number): boolean {
  return Math.abs(a - b) <= tol;
}

// ---------------------------------------------------------------------------
// 1–2. Pure math + sequence apportionment
// ---------------------------------------------------------------------------
function testPureMath() {
  console.log('\n[1] pure math');
  const vals = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  check('percentile p50', percentile(vals, 0.5) === 50, `got ${percentile(vals, 0.5)}`);
  check('percentile p95', percentile(vals, 0.95) === 100, `got ${percentile(vals, 0.95)}`);
  check('percentile p99', percentile(vals, 0.99) === 100, `got ${percentile(vals, 0.99)}`);
  check('percentile empty=NaN', Number.isNaN(percentile([], 0.5)));
  check('percentile monotonic', percentile(vals, 0.5) <= percentile(vals, 0.95));

  const st = parseServerTiming('db;dur=12.3, deserialize;dur=4.5');
  check('parseServerTiming db', st.db === 12.3, JSON.stringify(st));
  check('parseServerTiming deserialize', st.deserialize === 4.5, JSON.stringify(st));
  check('parseServerTiming null', Object.keys(parseServerTiming(null)).length === 0);

  // Little's law: 4 requests each 100ms, wall 100ms → concurrency 4.
  check('achievedConcurrency', achievedConcurrency([100, 100, 100, 100], 0.1) === 4);
  check('achievedConcurrency zero-wall', achievedConcurrency([1, 2], 0) === 0);

  check('transferMs', transferMs(1000, 10) === 100, `${transferMs(1000, 10)}`);

  console.log('\n[2] sequence apportionment');
  const wl = {
    scale: 'smoke',
    weights: { 'gene-view': 0.6, 'region-100kb': 0.2, 'variant-by-id': 0.15, search: 0.05 },
    queries: {
      'gene-view': [{ id: 'ENSG1' }, { id: 'ENSG2' }],
      'region-100kb': [{ region: 'chr21-1-2' }],
      'variant-by-id': [{ id: '21-1-G-A' }],
      search: [{ q: 'APP' }],
    },
  };
  const seq = buildSequence(wl, 100);
  check('buildSequence length', seq.length === 100, `${seq.length}`);
  const geneCount = seq.filter((q) => q.queryType === 'gene-view').length;
  check('buildSequence weight ~60% gene-view', approx(geneCount, 60, 2), `${geneCount}`);
  check('buildSequence gene-view is cacheable', seq.find((q) => q.queryType === 'gene-view')?.queryClass === 'cacheable');
  check('buildSequence region is uncacheable', seq.find((q) => q.queryType === 'region-100kb')?.queryClass === 'uncacheable');
  check('buildSequence builds gene path', !!seq.find((q) => q.path.startsWith('/api/gene/')));

  console.log('\n[2b] DoE cell planning');
  const opts = baseOpts('http://x', 'subset', ['es', 'postgres'], ['browser-minimal', 'full'], ['off', 'on'], [1, 10]);
  const cells = planCells(opts);
  check('planCells count = arms*widths*caches*conc', cells.length === 2 * 2 * 2 * 2, `${cells.length}`);
  check('planCells cold on lowest concurrency only', cells.filter((c) => c.coldProtocol).length === 2 * 2 * 2, `${cells.filter((c) => c.coldProtocol).length}`);
}

function baseOpts(
  apiUrl: string,
  scale: 'smoke' | 'subset' | 'full',
  arms: string[],
  widths: ('full' | 'browser-minimal')[],
  caches: ('off' | 'on')[],
  concurrencies: number[],
): RunnerOptions {
  return {
    scale,
    apiUrl,
    dbPath: ':memory:',
    arms,
    widths,
    caches,
    concurrencies,
    warmupCount: 5,
    measureCount: 30,
    coldWarmProbes: 8,
    coldAssertRatio: 1.2,
    execute: false,
    axis2: false,
    axis2Concurrencies: [1, 3],
    oracle: false,
    gitSha: 'selftest',
  };
}

// ---------------------------------------------------------------------------
// 3–9. End-to-end against the mock API, persisted to a temp SQLite file.
// ---------------------------------------------------------------------------
async function testEndToEnd() {
  console.log('\n[3-9] end-to-end against mock API');
  const mock = await startMockApi();
  const dbPath = resolve(tmpdir(), `gnomad-bench-selftest-${process.pid}.sqlite`);
  rmSync(dbPath, { force: true });

  try {
    const opts: RunnerOptions = {
      ...baseOpts(mock.url, 'smoke', ['es', 'gcs-cache-mem'], ['browser-minimal'], ['off', 'on'], [1, 5]),
      dbPath,
      coldResetUrl: mock.resetUrl,
      axis2: true,
      axis2Concurrencies: [1, 3],
      prodUrl: mock.url,
      bandwidthProbeUrl: mock.blobUrl,
    };
    const { suiteId, cells } = await runSuite(opts);

    const db = new DatabaseSync(dbPath);

    // 9. results landed
    const runRows = db.prepare('SELECT * FROM runs WHERE suite_id = ?').all(suiteId) as any[];
    check('runs rows written', runRows.length === cells && runRows.length > 0, `${runRows.length} vs ${cells}`);
    const reqCount = (db.prepare('SELECT count(*) c FROM requests').get() as any).c;
    check('requests rows written', reqCount > 0, `${reqCount}`);
    const pctCount = (db.prepare('SELECT count(*) c FROM percentiles').get() as any).c;
    check('percentiles rows written', pctCount > 0, `${pctCount}`);

    // axis-1 vs axis-2 partition
    const axis1 = runRows.filter((r) => r.tier === 'axis1');
    const axis2 = runRows.filter((r) => r.tier === 'axis2');
    check('axis-1 cells present', axis1.length > 0);
    check('axis-2 cells present', axis2.length > 0);

    // 4. warmup discard: every cell measured exactly measureCount, discarded warmupCount
    const sweepCells = axis1; // every axis-1 row is a concurrency sweep
    const measuredOk = sweepCells.every((r) => r.n_measured === opts.measureCount);
    check('warmup-discard: n_measured == measureCount', measuredOk, JSON.stringify(sweepCells.map((r) => r.n_measured)));
    const warmupOk = sweepCells.every((r) => r.n_warmup_discarded >= opts.warmupCount);
    check('warmup-discard: warmups recorded & excluded', warmupOk);

    // 3. cold protocol clears caches: the es concurrency=1 cell ran the protocol and cold>warm
    const esCold = axis1.find((r) => r.arm === 'es' && r.cache_mode === 'off' && r.target_concurrency === 1);
    check('cold protocol ran on es c=1', !!esCold && esCold.cold_protocol_ran === 1, JSON.stringify(esCold));
    check('cold > warm (assertion passed)', !!esCold && esCold.cold_assert_pass === 1,
      esCold ? `cold=${esCold.cold_ms} warm=${esCold.warm_median_ms} ratio=${esCold.cold_assert_ratio}` : 'no row');
    check('cold_ms > warm_median_ms numerically', !!esCold && esCold.cold_ms > esCold.warm_median_ms);

    // 5. ?no_cache injected for cache-off → x-cache 'bypass'; cache-on yields moka-hit
    const offRun = axis1.find((r) => r.arm === 'es' && r.cache_mode === 'off');
    const bypassRows = db.prepare(
      "SELECT count(*) c FROM requests WHERE run_id = ? AND phase='measure' AND cache_header='bypass'",
    ).get(offRun.id) as any;
    check('cache-off: x-cache == bypass (no_cache honored)', bypassRows.c > 0, `${bypassRows.c}`);
    const onRun = axis1.find((r) => r.arm === 'es' && r.cache_mode === 'on');
    const mokaRows = db.prepare(
      "SELECT count(*) c FROM requests WHERE run_id = ? AND cache_header='moka-hit'",
    ).get(onRun.id) as any;
    check('cache-on: moka-hit observed', mokaRows.c > 0, `${mokaRows.c}`);

    // 6. achieved concurrency ≈ target (low concurrency, generous tolerance for CI noise)
    const c5 = axis1.find((r) => r.arm === 'es' && r.cache_mode === 'off' && r.target_concurrency === 5);
    check('achieved concurrency ≈ target (5)', !!c5 && approx(c5.achieved_concurrency, 5, 2.0),
      c5 ? `achieved=${c5.achieved_concurrency}` : 'no row');

    // 7. percentile monotonicity + split timing recorded
    const pctRows = db.prepare('SELECT * FROM percentiles').all() as any[];
    const monotonic = pctRows.every((p) => p.p50_ms <= p.p95_ms + 1e-9 && p.p95_ms <= p.p99_ms + 1e-9);
    check('percentiles p50 ≤ p95 ≤ p99', monotonic);
    const splitOk = pctRows.some((p) => p.p50_db_ms != null && p.p50_deserialize_ms != null);
    check('split timing (db + deserialize) recorded', splitOk);

    // 8. axis-2 transfer subtraction
    check('axis-2 bandwidth calibrated', axis2.every((r) => r.bandwidth_bytes_per_ms > 0),
      JSON.stringify(axis2.map((r) => r.bandwidth_bytes_per_ms)));
    const a2run = axis2[0];
    const adjRows = db.prepare(
      'SELECT latency_wall_ms, adjusted_server_ms FROM requests WHERE run_id = ? AND adjusted_server_ms IS NOT NULL',
    ).all(a2run.id) as any[];
    check('axis-2 adjusted_server_ms recorded', adjRows.length > 0, `${adjRows.length}`);
    check('axis-2 adjusted ≤ wall (transfer subtracted)',
      adjRows.length > 0 && adjRows.every((r) => r.adjusted_server_ms <= r.latency_wall_ms + 1e-9));
    check('axis-2 transfer actually subtracted something',
      adjRows.some((r) => r.adjusted_server_ms < r.latency_wall_ms));

    db.close();
  } finally {
    await mock.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

async function main() {
  console.log('=== gnomad-bench Phase 5 runner — self-test ===');
  testPureMath();
  await testEndToEnd();
  console.log(`\n=== ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} ===`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('selftest crashed:', e);
  process.exit(1);
});
