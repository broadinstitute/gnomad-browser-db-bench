#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Tiny deterministic-fixture smoke benchmark for CI.
 *
 * This runs one fixed smoke cell against the local mock VariantBackend API and
 * verifies the durable SQLite contract. It makes no cloud calls and its timing
 * values are not scientific benchmark results.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startMockApi } from './mockapi.ts';
import { runSuite, type RunnerOptions } from './run.ts';

const dbPath = resolve(tmpdir(), `gnomad-bench-smoke-${process.pid}.sqlite`);
const sidecars = [dbPath, `${dbPath}-shm`, `${dbPath}-wal`];

async function main() {
  for (const path of sidecars) rmSync(path, { force: true });
  const mock = await startMockApi();

  try {
    const options: RunnerOptions = {
      scale: 'smoke',
      apiUrl: mock.url,
      dbPath,
      arms: ['duckdb'],
      widths: ['browser-minimal'],
      caches: ['off'],
      concurrencies: [1],
      warmupCount: 2,
      measureCount: 18,
      coldWarmProbes: 3,
      coldAssertRatio: 1.2,
      execute: false,
      axis2: false,
      axis2Concurrencies: [1],
      oracle: false,
      coldResetUrl: mock.resetUrl,
      gitSha: 'deterministic-fixture-smoke',
      axis3: false,
    };

    const { suiteId, cells } = await runSuite(options);
    assert.equal(cells, 1, 'the smoke benchmark must write exactly one cell');

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const run = db.prepare('SELECT * FROM runs WHERE suite_id = ?').get(suiteId) as
        | Record<string, number | string | null>
        | undefined;
      assert.ok(run, 'missing smoke run row');
      assert.equal(run.scale, 'smoke');
      assert.equal(run.arm, 'duckdb');
      assert.equal(run.schema_width, 'browser-minimal');
      assert.equal(run.cache_mode, 'off');
      assert.equal(run.target_concurrency, 1);
      assert.equal(run.n_measured, 18);
      assert.equal(run.n_errors, 0);
      assert.equal(run.cold_protocol_ran, 1);
      assert.equal(run.cold_assert_pass, 1);
      assert.equal(run.oracle_ran, 0);

      const requests = db
        .prepare('SELECT count(*) AS n FROM requests WHERE run_id = ?')
        .get(run.id) as { n: number };
      assert.equal(requests.n, 24, 'cold + probes + warmup + measured request count drifted');

      const queryTypes = db
        .prepare("SELECT DISTINCT query_type FROM requests WHERE run_id = ? AND phase = 'measure' ORDER BY query_type")
        .all(run.id)
        .map((row) => String((row as { query_type: string }).query_type));
      assert.deepEqual(queryTypes, ['gene-view', 'region-100kb', 'search', 'variant-by-id']);

      const percentileRows = db
        .prepare('SELECT count(*) AS n FROM percentiles WHERE run_id = ?')
        .get(run.id) as { n: number };
      assert.equal(percentileRows.n, 4, 'expected one percentile row per query type');
    } finally {
      db.close();
    }

    console.log('✓ deterministic fixture smoke wrote the expected SQLite contract');
  } finally {
    await mock.close();
    for (const path of sidecars) rmSync(path, { force: true });
  }
}

main().catch((error) => {
  console.error('deterministic fixture smoke failed:', error);
  process.exit(1);
});
