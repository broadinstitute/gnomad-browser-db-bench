#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * gnomad-bench — Phase 4 footprint recorder.
 *
 * Writes ONE row into the `arm_footprints` table of the shared results SQLite
 * store (the same DB the Phase 5 runner writes and the Phase 6 dashboard reads —
 * default results/bench.sqlite, see run.ts). The Phase 4 ingest orchestrator
 * (scripts/ingest.sh) invokes this from its verification stage, once per arm, on
 * the `--execute` final pass, passing the disk/RAM/ingest/$ figures it captured
 * from `df -B1` on each DB VM + the vm_type lookup.
 *
 * Mirrors run.ts's DB-writing style (node:sqlite DatabaseSync, applies schema.sql
 * idempotently so a fresh DB is fine) — no new dependency. CREATE TABLE IF NOT
 * EXISTS + INSERT OR REPLACE keyed on (arm, scale, schema_width) so re-running the
 * final pass overwrites cleanly.
 *
 * Usage (all flags optional except --arm/--scale/--width/--db):
 *   record-footprint.ts \
 *     --db results/bench.sqlite --arm postgres --scale subset --width browser-minimal \
 *     --disk-bytes 2576980378 --ram-bytes 858993459 --ingest-secs 1500 \
 *     --n-variants 4800000 --cache-blob-count 0 --vm-type n2-standard-16 \
 *     --monthly-cost-usd 540 --is-estimate 0 --notes "subset chr21+chr22"
 *
 * Numeric flags accept '' / 'null' / absent → SQL NULL.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

/** Parse a numeric flag: absent / '' / 'null' → null; otherwise Number (throws on NaN). */
function numArg(name: string): number | null {
  const v = arg(name);
  if (v == null || v === '' || v.toLowerCase() === 'null') return null;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`--${name} must be numeric (got ${v})`);
  return n;
}

function strArg(name: string): string | null {
  const v = arg(name);
  if (v == null || v === '' || v.toLowerCase() === 'null') return null;
  return v;
}

export function recordFootprint(): void {
  const dbPath = arg('db');
  const armName = arg('arm');
  const scale = arg('scale');
  const width = arg('width');
  if (!dbPath || !armName || !scale || !width) {
    throw new Error('record-footprint requires --db, --arm, --scale and --width');
  }

  const db = new DatabaseSync(dbPath);
  // Apply the cross-phase schema idempotently (matches run.ts ResultsDb ctor) so
  // this works against a fresh DB as well as one the runner already created.
  db.exec(readFileSync(resolve(HERE, 'schema.sql'), 'utf8'));

  // Column order matches schema.sql arm_footprints EXACTLY.
  db.prepare(
    `INSERT OR REPLACE INTO arm_footprints (
       arm, scale, schema_width, measured_at, is_estimate,
       disk_bytes, ram_bytes, ingest_secs, n_variants, cache_blob_count,
       vm_type, monthly_cost_usd, notes
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    armName,
    scale,
    width,
    strArg('measured-at') ?? new Date().toISOString(),
    numArg('is-estimate') ?? 0, // 0 = measured (Phase 4); ingest passes 0
    numArg('disk-bytes'),
    numArg('ram-bytes'),
    numArg('ingest-secs'),
    numArg('n-variants'),
    numArg('cache-blob-count'),
    strArg('vm-type'),
    numArg('monthly-cost-usd'),
    strArg('notes'),
  );
  db.close();
  console.log(
    `arm_footprints <- ${armName} (${scale}/${width}) disk=${numArg('disk-bytes')}B ` +
      `vm=${strArg('vm-type')} -> ${dbPath}`,
  );
}

function isMain(): boolean {
  const entry = process.argv[1];
  return !!entry && import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
  try {
    recordFootprint();
  } catch (e) {
    console.error('record-footprint failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
