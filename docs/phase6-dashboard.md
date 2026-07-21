# Phase 6 — Benchmark results dashboard

A TypeScript + Visx dashboard (forked style from `gnomad-browser-lite/frontend`)
that reads the **Phase-5 SQLite results store** and renders the publication
figures, each exportable to SVG/PDF.

| Piece | Location |
|-------|----------|
| Dashboard page | `frontend/src/pages/Benchmark.tsx` |
| Figures (Visx) | `frontend/src/charts/{BoxPlot,StackedTimingBars,SaturationCurve,EndToEndBars,DiskCostTable,Legend}.tsx` |
| Pure data transforms | `frontend/src/data/selectors.ts` (+ `types.ts`) |
| SVG/PDF export | `frontend/src/export/svgExport.ts` |
| SQLite → JSON bridge | `frontend/scripts/export-results.ts` |
| Synthetic fixture + sample | `frontend/scripts/make-fixture.ts` → `src/fixtures/{bench.sqlite,sample.json}` |
| Acceptance self-test | `frontend/scripts/selftest.ts` |

## Figures

- **Latency distribution** — box plots, log y-axis. Box = p25–p75, line = median
  (p50, never a mean), whiskers = min–p95, dot = p99 tail. Per-arm, per query type.
- **Where the time goes** — stacked bars decomposing median wall latency into
  datastore query / JSON deserialize / API-route+network remainder (the
  split-timing methodology). Linear axis (segments are additive).
- **Concurrency saturation** — p95 latency (or throughput) vs offered concurrency
  1→250, both log; points that logged request errors are ringed red.
- **gcs-cache bifurcation** — **Cacheable (Gene Views)** vs **Uncacheable (Tail)**
  side-by-side. A genes-only cache is never averaged across the whole workload;
  the uncacheable panel shows it falling back to the `hail-gcs` baseline — framed
  as a hot-path optimization, **not** a tail DB-beater.
- **End-to-End Client Latency** — axis-2 (live prod / rust-stack) and axis-3
  (client-wasm) grouped **together** and apart from the axis-1 in-zone figures
  (axis-3 is only comparable to a full client round-trip). The one-time WASM init
  is a separate greyed bar, never folded into per-query latency. RTT count annotated.
- **Disk / RAM / ingest / cost** — the cost half; reads `arm_footprints`.
- **Validity audit (HUMAN GATE)** — per-cell provenance: achieved vs target
  concurrency, error counts, cold-protocol verdict (cold > warm), oracle pass/fail.

## Cross-phase contracts

1. **Reads the Phase-5 SQLite schema verbatim** (`benchmark/schema.sql`: `runs`,
   `percentiles`, `requests`). The dashboard does NOT re-aggregate from raw —
   `scripts/export-results.ts` computes every quantile with the SAME nearest-rank
   percentile the runner uses, so the exported numbers reconcile with the
   runner's own `percentiles` rows. `selftest.ts` pins "exported value == direct
   SQLite re-query" so a transform bug cannot slip in.
2. **`arm_footprints` table (added to `benchmark/schema.sql`)** — the durable home
   for the disk/$ table. The Phase-5 runner does not write it; **Phase-4 ingest's
   final pass populates it** (one row per arm/scale/width from `df -h` + the
   Phase-0 sizing extrapolation), and this dashboard reads it. Additive
   (`CREATE TABLE IF NOT EXISTS`) so it never disturbs an existing results DB; the
   table degrades gracefully (empty → "no footprint rows yet" message).
3. **Axis-3 columns** (`requests.rtt_count`, `network_rtt_ms`, `wasm_decode_ms`,
   `wasm_init_ms`) are consumed by the End-to-End figure exactly as Phase-7's
   Playwright harness writes them (`tier='client-wasm'`).

## Build and synthetic validation

The dashboard implementation is validated against a **synthetic local fixture**
(`make-fixture.ts` applies the real `benchmark/schema.sql` and inserts
deterministic axis-1/2/3 runs + footprints). These checks validate code and data
contracts, not datastore performance:

```bash
cd frontend
npm ci                            # exact versions from package-lock.json
npm run make-fixture              # build src/fixtures/{bench.sqlite,sample.json}
npm run selftest                  # acceptance: numbers==DB, renders, export works
npm run typecheck                 # tsc clean (app + node configs)
npm run build                     # vite production build (full Visx/styled pipeline)
```

`selftest.ts` covers the briefing's acceptance criteria without a browser:
exporter aggregation == direct SQLite re-query; selectors read those numbers
verbatim (the one derived quantity — the stacked-timing remainder — is pinned);
bifurcation splits by the runner's `query_class`; `BenchmarkView` renders under
`react-dom/server` with no error and a DB-derived median appears in the rendered
figure markup; and SVG export of a real rendered figure is a valid standalone SVG.

## Real-result review path

A preliminary smoke-scale results database exists outside version control, but
no real-result snapshot is published. The committed fixture and CI smoke are
synthetic contract tests, not performance evidence. Larger-scale validity runs
and final figure approval remain deferred. To inspect any real database,
use the same export path below and keep the synthetic fallback clearly distinct.

1. **Point the dashboard at the live results store** and regenerate the snapshot:
   ```bash
   cd frontend
   npm run export-results -- --db ../benchmark/results/bench.sqlite --out public/benchmark-data.json
   npm run dev                    # or: npm run build && npm run preview
   ```
   With a live `public/benchmark-data.json` the banner flips to "Live results";
   absent it, the committed synthetic `fixtures/sample.json` is shown.
2. **Disk/cost table** renders only once Phase-4's `--execute` final pass has
   `INSERT`ed `arm_footprints` rows into the results DB (from `df -h` per DB VM).
3. **HUMAN GATE — final figure approval (deferred):** with real numbers loaded,
   review that the figures tell the truth before publication —
   - axis scales are log where ranges span orders of magnitude (latency, saturation);
   - distributions/percentiles and error bars are shown (box plots, p95 saturation,
     red-ringed error points) — never bare means;
   - the gcs-cache arm is presented bifurcated (Cacheable vs Uncacheable) and is
     **not** framed as beating the databases on the uncacheable tail;
   - the Validity-audit panel shows cold-protocol verified (cold > warm) and the
     equivalence oracle passing for every cell whose numbers are charted.
   Surface the rendered figures for sign-off, then export the approved set to
   SVG/PDF from each figure's export buttons.
