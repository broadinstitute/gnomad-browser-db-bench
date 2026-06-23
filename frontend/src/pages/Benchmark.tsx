/**
 * Phase 6 — gnomAD datastore benchmark dashboard.
 *
 * Reads the Phase-5 SQLite results store (via the exported JSON snapshot) and
 * renders the publication figures: latency box plots, DB-vs-decode stacked bars,
 * concurrency-saturation curves, the bifurcated cache view, the End-to-End
 * Client Latency panel (axis-2 + axis-3), and the disk/cost table — each
 * exportable to SVG/PDF.
 *
 * `BenchmarkView` is a PURE component (data in via props) so it renders under
 * react-dom/server in scripts/selftest.ts — that's how "renders without error"
 * and "on-screen numbers == DB values" are checked without a browser.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import styled from '../styled.ts';
import type { BenchmarkData } from '../data/types.ts';
import { loadBenchmarkData, sampleData } from '../data/loadData.ts';
import {
  cacheBifurcation,
  endToEndLatency,
  footprintTable,
  latencyDistribution,
  saturationCurves,
  timingBreakdown,
  validityAudit,
  type CellFilter,
} from '../data/selectors.ts';
import { BoxPlot } from '../charts/BoxPlot.tsx';
import { StackedTimingBars } from '../charts/StackedTimingBars.tsx';
import { SaturationCurveChart } from '../charts/SaturationCurve.tsx';
import { EndToEndBars } from '../charts/EndToEndBars.tsx';
import { DiskCostTable } from '../charts/DiskCostTable.tsx';
import { ResponsiveChart } from '../charts/ResponsiveChart.tsx';
import { Legend } from '../charts/Legend.tsx';
import { downloadPdf, downloadSvg } from '../export/svgExport.ts';
import { COLORS, SEGMENT_COLORS } from '../theme.ts';
import { shortArm } from '../charts/chartUtils.ts';

// ---------------------------------------------------------------------------
// layout primitives
// ---------------------------------------------------------------------------
const Page = styled.div`
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  background: ${COLORS.pageBg};
  color: ${COLORS.ink};
  min-height: 100vh;
  padding: 24px 32px 64px;
`;
const H1 = styled.h1`
  font-size: 22px;
  margin: 0 0 4px;
`;
const Sub = styled.div`
  color: ${COLORS.subtle};
  font-size: 13px;
  margin-bottom: 16px;
`;
const Controls = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  align-items: center;
  background: ${COLORS.panel};
  border: 1px solid ${COLORS.grid};
  border-radius: 8px;
  padding: 10px 14px;
  margin-bottom: 20px;
  font-size: 13px;
`;
const Field = styled.label`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: ${COLORS.subtle};
  select {
    font-size: 13px;
    padding: 2px 6px;
  }
`;
const Grid = styled.div`
  display: grid;
  /* One figure per row: full-width panels mean no horizontal scrolling and
     the x-axis bands (one per arm) stay well separated. */
  grid-template-columns: 1fr;
  gap: 20px;
`;
const Card = styled.section`
  background: ${COLORS.panel};
  border: 1px solid ${COLORS.grid};
  border-radius: 8px;
  padding: 14px 16px;
`;
const CardHead = styled.div`
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 4px;
`;
const CardTitle = styled.h2`
  font-size: 15px;
  margin: 0;
`;
const Note = styled.p`
  font-size: 12px;
  color: ${COLORS.subtle};
  margin: 4px 0 10px;
  line-height: 1.45;
`;
const Btn = styled.button`
  font-size: 11px;
  padding: 3px 8px;
  border: 1px solid ${COLORS.grid};
  border-radius: 4px;
  background: #fff;
  cursor: pointer;
  &:hover {
    background: ${COLORS.pageBg};
  }
`;
const Banner = styled.div<{ $live: boolean }>`
  font-size: 12px;
  padding: 6px 12px;
  border-radius: 6px;
  margin-bottom: 16px;
  background: ${(p) => (p.$live ? '#ecfdf5' : '#fffbeb')};
  color: ${(p) => (p.$live ? COLORS.good : COLORS.warn)};
  border: 1px solid ${(p) => (p.$live ? '#a7f3d0' : '#fde68a')};
`;

// ---------------------------------------------------------------------------
// figure panel with SVG/PDF export
// ---------------------------------------------------------------------------
function FigurePanel({
  title,
  exportName,
  note,
  legend,
  children,
}: {
  title: string;
  exportName: string;
  note?: React.ReactNode;
  legend?: React.ReactNode;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const grabSvg = (): SVGSVGElement | null => ref.current?.querySelector('svg') ?? null;
  return (
    <Card>
      <CardHead>
        <CardTitle>{title}</CardTitle>
        <div style={{ display: 'flex', gap: 6 }}>
          <Btn type="button" onClick={() => { const s = grabSvg(); if (s) downloadSvg(s, `${exportName}.svg`); }}>
            SVG
          </Btn>
          <Btn type="button" onClick={() => { const s = grabSvg(); if (s) void downloadPdf(s, `${exportName}.pdf`); }}>
            PDF
          </Btn>
        </div>
      </CardHead>
      {note ? <Note>{note}</Note> : null}
      {legend}
      <div ref={ref} style={{ overflowX: 'hidden' }}>
        {children}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// the pure view
// ---------------------------------------------------------------------------
export function BenchmarkView({ data, source }: { data: BenchmarkData; source: 'live' | 'fixture' }) {
  const axis1 = useMemo(() => data.runs.filter((r) => r.tier === 'axis1'), [data]);
  const scales = useMemo(() => [...new Set(axis1.map((r) => r.scale))], [axis1]);
  const widths = useMemo(() => [...new Set(axis1.map((r) => r.schemaWidth))], [axis1]);
  const caches = useMemo(() => [...new Set(axis1.map((r) => r.cacheMode))], [axis1]);

  const [scale, setScale] = useState<string>(() => (scales.includes('subset') ? 'subset' : scales[0] ?? 'subset'));
  const [schemaWidth, setSchemaWidth] = useState<string>(
    () => (widths.includes('browser-minimal') ? 'browser-minimal' : widths[0] ?? 'browser-minimal'),
  );
  const [cacheMode, setCacheMode] = useState<string>(() => (caches.includes('off') ? 'off' : caches[0] ?? 'off'));
  const [queryType, setQueryType] = useState('gene-view');
  const [satMetric, setSatMetric] = useState<'p95' | 'throughput'>('p95');
  const [timingServerOnly, setTimingServerOnly] = useState(false);

  const cell: CellFilter = { scale, schemaWidth, cacheMode, tier: 'axis1', targetConcurrency: 1 };
  const sweepCell: CellFilter = { scale, schemaWidth, cacheMode, tier: 'axis1' };

  const queryTypes = useMemo(
    () => [...new Set(data.latency.map((b) => b.queryType))].sort(),
    [data],
  );

  const boxes = latencyDistribution(data, cell, queryType);
  const timing = timingBreakdown(data, cell, queryType);
  const curves = saturationCurves(data, sweepCell);
  const bif = cacheBifurcation(data, cell);
  const cacheableBoxes = latencyDistribution(data, cell, 'gene-view');
  const uncacheableBoxes = latencyDistribution(data, cell, 'region-100kb');
  const e2e = endToEndLatency(data, { scale });
  const foot = footprintTable(data, { scale, schemaWidth });
  const audit = validityAudit(data, sweepCell);

  const armLabel = (b: { arm: string }) => shortArm(b.arm);

  return (
    <Page>
      <H1>gnomAD datastore benchmark</H1>
      <Sub>
        Elasticsearch-replacement comparison · exported {new Date(data.exportedAt).toLocaleString()} ·{' '}
        {data.runs.length} runs · git {data.runs[0]?.gitSha ?? '—'}
      </Sub>
      <Banner $live={source === 'live'}>
        {source === 'live'
          ? 'Live results from the Phase-5 SQLite store.'
          : 'Synthetic fixture data (no benchmark has been run yet). Run scripts/export-results.ts against a real results DB to replace it.'}
      </Banner>

      <Controls>
        <Field>
          scale
          <select value={scale} onChange={(e) => setScale(e.target.value)}>
            {scales.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </Field>
        <Field>
          schema width
          <select value={schemaWidth} onChange={(e) => setSchemaWidth(e.target.value)}>
            {widths.map((w) => (
              <option key={w} value={w}>{w}</option>
            ))}
          </select>
        </Field>
        <Field>
          cache
          <select value={cacheMode} onChange={(e) => setCacheMode(e.target.value)}>
            {caches.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </Field>
        <Field>
          query type
          <select value={queryType} onChange={(e) => setQueryType(e.target.value)}>
            {queryTypes.map((q) => (
              <option key={q} value={q}>{q}</option>
            ))}
          </select>
        </Field>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: COLORS.subtle }}>
          axis-1 cell: {scale} / {schemaWidth} / cache-{cacheMode} · concurrency 1
        </span>
      </Controls>

      <Grid>
        <FigurePanel
          title={`Latency distribution — ${queryType}`}
          exportName={`latency-${queryType}-${scale}`}
          note={
            <>
              Box = p25–p75, thick line = <b>median (p50, never mean)</b>, whiskers = min–p95, dot = p99
              tail. Log y-axis (latencies span orders of magnitude).
            </>
          }
        >
          <ResponsiveChart height={380} render={(w) => (
            <BoxPlot boxes={boxes} width={w} height={380} title={`${queryType} · ${scale}`} labelOf={armLabel} />
          )} />
        </FigurePanel>

        <FigurePanel
          title={`Where the time goes — ${queryType}`}
          exportName={`timing-${queryType}-${scale}${timingServerOnly ? '-server' : ''}`}
          note={
            <>
              Median wall latency split into datastore query, JSON deserialize, and API-route/network
              remainder — the split-timing methodology that stops fast serde from masking real DB latency.{' '}
              {timingServerOnly
                ? 'Showing server-side compute only (db + deserialize); the ~6.5 s payload/transfer floor is dropped and the axis rescaled.'
                : 'The remainder is dominated by the ~22 MB payload transfer to an out-of-zone client.'}{' '}
              <button
                style={{ fontSize: 11, marginLeft: 4, cursor: 'pointer' }}
                onClick={() => setTimingServerOnly((v) => !v)}
              >
                {timingServerOnly ? 'show full wall (incl. network)' : 'show server compute only (db + deserialize)'}
              </button>
            </>
          }
          legend={
            <Legend
              items={[
                { label: 'db query', color: SEGMENT_COLORS.db },
                { label: 'deserialize', color: SEGMENT_COLORS.deserialize },
                ...(timingServerOnly
                  ? []
                  : [{ label: 'route + network', color: SEGMENT_COLORS.remainder }]),
              ]}
            />
          }
        >
          <ResponsiveChart height={380} render={(w) => (
            <StackedTimingBars
              rows={timing}
              width={w}
              height={380}
              includeRemainder={!timingServerOnly}
              title={`${queryType} · ${scale}${timingServerOnly ? ' · server compute' : ''}`}
            />
          )} />
        </FigurePanel>

        <FigurePanel
          title="Concurrency saturation"
          exportName={`saturation-${scale}`}
          note={
            <>
              {satMetric === 'p95' ? 'p95 latency' : 'throughput'} vs offered concurrency (1→250), both
              log. Red-ringed points logged request errors — load-shedding can't pass as a latency win.{' '}
              <button
                style={{ fontSize: 11, marginLeft: 4, cursor: 'pointer' }}
                onClick={() => setSatMetric(satMetric === 'p95' ? 'throughput' : 'p95')}
              >
                show {satMetric === 'p95' ? 'throughput' : 'p95 latency'}
              </button>
            </>
          }
        >
          <ResponsiveChart height={400} render={(w) => (
            <SaturationCurveChart curves={curves} width={w} height={400} metric={satMetric} title={`${scale} · ${schemaWidth}`} />
          )} />
        </FigurePanel>

        <FigurePanel
          title="Disk / RAM / ingest / cost"
          exportName={`footprint-${scale}`}
          note="The cost half of the comparison. Footprints from Phase-4 ingest (df -h) and Phase-0 sizing; (est.) marks projected rows."
        >
          <DiskCostTable rows={foot} />
        </FigurePanel>
      </Grid>

      <h2 style={{ fontSize: 17, margin: '28px 0 6px' }}>
        gcs-cache arm — bifurcated reporting (fairness)
      </h2>
      <Note style={{ maxWidth: 920 }}>
        A genes-only cache <b>structurally cannot</b> answer the long tail, so its results are never
        averaged across the whole workload. <b>Cacheable</b> = gene-views (O(1) lookup vs DB query).{' '}
        <b>Uncacheable</b> = ad-hoc region/search/variant-by-id, where the cache falls through to the{' '}
        <code>hail-gcs</code> baseline. The cache is a hot-path topology optimization, <b>not</b> a
        universal DB replacement — note it does <b>not</b> beat the databases on the uncacheable tail.
      </Note>
      <Grid>
        <FigurePanel
          title="Cacheable (Gene Views)"
          exportName={`cacheable-${scale}`}
          note="gcs-cache O(1) lookup vs database gene-view latency."
        >
          <ResponsiveChart height={380} render={(w) => (
            <BoxPlot boxes={cacheableBoxes} width={w} height={380} title="gene-view · cacheable" labelOf={armLabel} />
          )} />
        </FigurePanel>
        <FigurePanel
          title="Uncacheable (Tail)"
          exportName={`uncacheable-${scale}`}
          note="Region/search/variant-by-id. gcs-cache here == its hail-gcs fallback — NOT a DB win."
        >
          <ResponsiveChart height={380} render={(w) => (
            <BoxPlot boxes={uncacheableBoxes} width={w} height={380} title="region · uncacheable" labelOf={armLabel} />
          )} />
        </FigurePanel>
      </Grid>
      <Note>
        Cache arms detected:{' '}
        {bif.cacheArms.length ? bif.cacheArms.join(', ') : '— (none in this cell)'} · cacheable boxes:{' '}
        {bif.cacheable.length} · uncacheable boxes: {bif.uncacheable.length}
      </Note>

      <h2 style={{ fontSize: 17, margin: '28px 0 6px' }}>End-to-End Client Latency (axis-2 + axis-3)</h2>
      <Note style={{ maxWidth: 920 }}>
        Live-prod (axis-2) and browser-direct (axis-3) charted together and apart from the axis-1
        in-zone figures — axis-3 is only comparable to a full client round-trip, never to a warm in-zone
        DB query. The one-time WASM init is a separate greyed bar, never folded into per-query latency.
      </Note>
      <Grid>
        <FigurePanel
          title="Client round-trip latency"
          exportName={`e2e-${scale}`}
          note="client-wasm hot bar = network RTT + wasm decode; axis-2 bar = p50 server time."
          legend={
            <Legend
              items={[
                { label: 'network RTT', color: SEGMENT_COLORS.networkRtt },
                { label: 'wasm decode', color: SEGMENT_COLORS.wasmDecode },
                { label: 'axis-2 p50', color: SEGMENT_COLORS.db },
                { label: 'wasm init (1×)', color: SEGMENT_COLORS.wasmInit, dashed: true },
              ]}
            />
          }
        >
          <ResponsiveChart height={400} render={(w) => (
            <EndToEndBars bars={e2e} width={w} height={400} title={`end-to-end · ${scale}`} />
          )} />
        </FigurePanel>
      </Grid>

      <ValiditySection rows={audit} />
    </Page>
  );
}

// ---------------------------------------------------------------------------
// validity / human-gate panel
// ---------------------------------------------------------------------------
const AuditTable = styled.table`
  border-collapse: collapse;
  font-size: 12px;
  width: 100%;
  th,
  td {
    padding: 5px 10px;
    border-bottom: 1px solid ${COLORS.grid};
    text-align: right;
  }
  th:first-child,
  td:first-child {
    text-align: left;
  }
`;
const Pill = styled.span<{ $tone: 'good' | 'bad' | 'muted' }>`
  font-weight: 600;
  color: ${(p) => (p.$tone === 'good' ? COLORS.good : p.$tone === 'bad' ? COLORS.bad : COLORS.subtle)};
`;

function ValiditySection({ rows }: { rows: ReturnType<typeof validityAudit> }) {
  return (
    <Card style={{ marginTop: 28 }}>
      <CardTitle>Validity audit — figure-truthfulness (HUMAN GATE)</CardTitle>
      <Note>
        Before approving figures, confirm: axes are log where ranges span orders of magnitude;
        percentiles/error bars are shown (box plots, p95 saturation); and the cache arm is framed as a
        hot-path optimization, not a tail DB-beater. Per-cell provenance below — cold protocol must
        verify (cold &gt; warm) and the equivalence oracle must pass for a cell's numbers to be trusted.
      </Note>
      <div style={{ overflowX: 'auto' }}>
        <AuditTable>
          <thead>
            <tr>
              <th>arm</th>
              <th>tier</th>
              <th>target conc.</th>
              <th>achieved</th>
              <th>errors</th>
              <th>cold&gt;warm</th>
              <th>cold ratio</th>
              <th>oracle</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.runId}>
                <td>{shortArm(r.arm)}</td>
                <td>{r.tier}</td>
                <td>{r.targetConcurrency}</td>
                <td>{r.achievedConcurrency != null ? r.achievedConcurrency.toFixed(1) : '—'}</td>
                <td>
                  <Pill $tone={r.nErrors > 0 ? 'bad' : 'muted'}>{r.nErrors}</Pill>
                </td>
                <td>
                  {r.coldAssertPass == null ? (
                    <Pill $tone="muted">n/a</Pill>
                  ) : (
                    <Pill $tone={r.coldAssertPass ? 'good' : 'bad'}>{r.coldAssertPass ? 'yes' : 'NO'}</Pill>
                  )}
                </td>
                <td>{r.coldAssertRatio != null ? `${r.coldAssertRatio.toFixed(2)}×` : '—'}</td>
                <td>
                  {r.oraclePass == null ? (
                    <Pill $tone="muted">n/a</Pill>
                  ) : (
                    <Pill $tone={r.oraclePass ? 'good' : 'bad'}>{r.oraclePass ? 'pass' : 'FAIL'}</Pill>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </AuditTable>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// data-loading wrapper (default export / route entry)
// ---------------------------------------------------------------------------
export default function Benchmark() {
  const [state, setState] = useState<{ data: BenchmarkData; source: 'live' | 'fixture' } | null>(null);
  useEffect(() => {
    let active = true;
    void loadBenchmarkData().then((r) => {
      if (active) setState(r);
    });
    return () => {
      active = false;
    };
  }, []);
  // render the fixture immediately on first paint; swap to live when it loads.
  // `key` forces a remount when the source flips fixture→live so the control
  // defaults (scale/width/cache) are recomputed from the live data — otherwise
  // the once-only useState initializer can pin `scale` to a value (e.g.
  // 'subset', present in the fixture) that the live store doesn't contain,
  // filtering every panel to empty.
  const view = state ?? { data: sampleData, source: 'fixture' as const };
  return <BenchmarkView key={view.source} data={view.data} source={view.source} />;
}
