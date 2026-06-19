#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Phase-6 dashboard self-test (synthetic-fixture validation — NO real data/infra).
 *
 * Exercises the briefing's acceptance criteria without a browser:
 *   1. exporter aggregation == direct SQLite re-query (the "numbers == DB" core)
 *   2. selectors read those numbers verbatim (no transform drift); the one
 *      derived quantity (stacked-timing remainder) is pinned
 *   3. bifurcation splits cacheable vs uncacheable by the runner's class
 *   4. BenchmarkView renders under react-dom/server WITHOUT error, and a
 *      DB-derived median actually appears in the rendered figure markup
 *   5. SVG export of a real rendered figure is a valid standalone SVG document
 *
 * Run: node --experimental-strip-types scripts/selftest.ts   (or npm run selftest)
 */
import { DatabaseSync } from 'node:sqlite';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { buildFixture } from './make-fixture.ts';
import { buildBenchmarkData, percentile } from './export-results.ts';
import {
  cacheBifurcation,
  latencyDistribution,
  saturationCurves,
  timingBreakdown,
  endToEndLatency,
} from '../src/data/selectors.ts';
import { BenchmarkView } from '../src/pages/Benchmark.tsx';
import { BoxPlot } from '../src/charts/BoxPlot.tsx';
import { ensureSvgNamespaces, isStandaloneSvg } from '../src/export/svgExport.ts';
import { fmtMs } from '../src/theme.ts';

let failures = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ---------------------------------------------------------------------------
// Build the fixture in memory and export it.
// ---------------------------------------------------------------------------
const db = new DatabaseSync(':memory:');
buildFixture(db, 'st');
const data = buildBenchmarkData(db, ':memory:');

console.log('\n[1] exporter aggregation == direct SQLite re-query');
{
  // Re-query postgres gene-view measured latencies straight from the DB and
  // recompute the percentiles; they must equal the exported box exactly.
  const runId = 'st:postgres:bm:off:c1:axis1';
  const rows = db
    .prepare(
      `SELECT latency_wall_ms AS l FROM requests
        WHERE run_id=? AND query_type='gene-view' AND phase='measure' AND error=0`,
    )
    .all(runId) as unknown as Array<{ l: number }>;
  const lat = rows.map((r) => Number(r.l));
  const box = data.latency.find((b) => b.runId === runId && b.queryType === 'gene-view')!;
  check('box exists', !!box);
  check('n matches row count', box.n === lat.length, `${box.n} vs ${lat.length}`);
  check('p50 == direct query', box.p50 === percentile(lat, 0.5), `${box.p50} vs ${percentile(lat, 0.5)}`);
  check('p95 == direct query', box.p95 === percentile(lat, 0.95));
  check('p99 == direct query', box.p99 === percentile(lat, 0.99));
  check('p25 <= p50 <= p75', box.p25 <= box.p50 && box.p50 <= box.p75);
  check('min <= p25, p95 <= max', box.min <= box.p25 && box.p95 <= box.max);

  // overall per-run percentile == recompute across ALL measured requests.
  const allRows = db
    .prepare(`SELECT latency_wall_ms AS l FROM requests WHERE run_id=? AND phase='measure' AND error=0`)
    .all(runId) as unknown as Array<{ l: number }>;
  const overall = allRows.map((r) => Number(r.l));
  const run = data.runs.find((r) => r.id === runId)!;
  check('overallP95 == direct query', run.overallP95Ms === percentile(overall, 0.95));
}

console.log('\n[2] selectors read DB numbers verbatim; remainder math pinned');
{
  const cell = { scale: 'subset', schemaWidth: 'browser-minimal', cacheMode: 'off', tier: 'axis1', targetConcurrency: 1 };
  const boxes = latencyDistribution(data, cell, 'gene-view');
  check('latencyDistribution returns arms', boxes.length >= 4, `${boxes.length}`);
  const pg = boxes.find((b) => b.arm === 'postgres')!;
  const pgBox = data.latency.find((b) => b.runId === pg.runId && b.queryType === 'gene-view')!;
  check('selector box === exporter box (same p50)', pg.box.p50 === pgBox.p50);

  const seg = timingBreakdown(data, cell, 'gene-view').find((s) => s.arm === 'postgres')!;
  const expectedRemainder = Math.max(0, pgBox.p50 - (pgBox.dbP50 ?? 0) - (pgBox.deserializeP50 ?? 0));
  check('remainder == max(0, p50 - db - deserialize)', seg.remainder === expectedRemainder, `${seg.remainder} vs ${expectedRemainder}`);
  check('segments sum to total (within fp eps)', Math.abs(seg.db + seg.deserialize + seg.remainder - seg.total) < 1e-9);

  const curves = saturationCurves(data, { scale: 'subset', schemaWidth: 'browser-minimal', cacheMode: 'off', tier: 'axis1' });
  const pgCurve = curves.find((c) => c.arm === 'postgres')!;
  check('saturation curve sorted by concurrency', pgCurve.points.map((p) => p.targetConcurrency).join(',') === '1,10,50');
}

console.log('\n[3] cache bifurcation splits by runner class');
{
  const cell = { scale: 'subset', schemaWidth: 'browser-minimal', cacheMode: 'off', tier: 'axis1', targetConcurrency: 1 };
  const bif = cacheBifurcation(data, cell);
  check('detects gcs-cache arm', bif.cacheArms.includes('gcs-cache-mem'));
  check('cacheable boxes are all gene-view class', bif.cacheable.every((b) => b.queryClass === 'cacheable'));
  check('uncacheable boxes are tail class', bif.uncacheable.every((b) => b.queryClass === 'uncacheable'));
  // honest framing must hold in the data: gcs-cache beats DBs on gene-view but
  // NOT on the uncacheable tail (it equals its hail-gcs fallback there).
  const geneCache = bif.cacheable.find((b) => b.arm === 'gcs-cache-mem')!.box.p50;
  const genePg = bif.cacheable.find((b) => b.arm === 'postgres')!.box.p50;
  check('cache wins the cacheable path (gene-view)', geneCache < genePg, `${geneCache} vs ${genePg}`);
  const tailCache = bif.uncacheable.find((b) => b.arm === 'gcs-cache-mem' && b.queryType === 'region-100kb')!.box.p50;
  const tailHail = data.latency.find((b) => b.runId === 'st:hail-gcs:bm:off:c1:axis1' && b.queryType === 'region-100kb')!.p50;
  check('cache tail ~ hail-gcs baseline (not a DB win)', Math.abs(tailCache - tailHail) / tailHail < 0.25, `${tailCache} vs ${tailHail}`);
}

console.log('\n[4] BenchmarkView renders under react-dom/server (no throw)');
let markup = '';
{
  markup = renderToStaticMarkup(createElement(BenchmarkView, { data, source: 'fixture' }));
  check('produced markup', markup.length > 1000);
  check('contains an <svg>', markup.includes('<svg'));
  check('has bifurcation headings', markup.includes('Cacheable (Gene Views)') && markup.includes('Uncacheable (Tail)'));
  check('has end-to-end section', markup.includes('End-to-End Client Latency'));
  check('has HUMAN GATE validity panel', markup.includes('HUMAN GATE'));

  // on-screen == DB: a DB-derived median (postgres gene-view p50) is rendered.
  const pgP50 = data.latency.find((b) => b.runId === 'st:postgres:bm:off:c1:axis1' && b.queryType === 'gene-view')!.p50;
  check('rendered figure shows the DB median', markup.includes(fmtMs(pgP50)), `looking for "${fmtMs(pgP50)}"`);

  // end-to-end bars present for axis-2 + axis-3
  const e2e = endToEndLatency(data, { scale: 'subset' });
  check('end-to-end has axis2 + axis3 bars', e2e.some((b) => b.tier === 'axis2') && e2e.some((b) => b.tier === 'client-wasm'));
  check('axis-3 carries a separate wasm init', e2e.some((b) => (b.wasmInitMs ?? 0) > 0));
}

console.log('\n[5] SVG export of a real rendered figure is a standalone SVG');
{
  const cell = { scale: 'subset', schemaWidth: 'browser-minimal', cacheMode: 'off', tier: 'axis1', targetConcurrency: 1 };
  const boxes = latencyDistribution(data, cell, 'gene-view');
  const svgMarkup = renderToStaticMarkup(createElement(BoxPlot, { boxes, title: 'export test' }));
  const standalone = ensureSvgNamespaces(svgMarkup);
  check('export is a standalone SVG document', isStandaloneSvg(standalone), standalone.slice(0, 80));
  check('export keeps a white background', standalone.includes('fill="#ffffff"'));
  check('export declares the SVG namespace', standalone.includes('xmlns="http://www.w3.org/2000/svg"'));
}

db.close();
console.log(failures === 0 ? '\n✓ all dashboard self-tests passed' : `\n✗ ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
