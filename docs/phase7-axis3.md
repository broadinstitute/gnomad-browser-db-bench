# Phase 7 — Axis 3: browser-direct (client-wasm)

The logical extreme of the GCS direction: **no API server, no server-side
datastore**. The browser queries object storage on the CORS-enabled export bucket
directly over HTTP. Compute cost ≈ $0; the bill is paid in network round-trips.
Two variants, both benchmarked from a headless browser (Playwright) running **in
the export bucket's GCP zone** to establish the RTT-bound baseline.

| Arm | Mechanism | RTTs | New code |
|-----|-----------|------|----------|
| `wasm-gcs-cached` | Browser `fetch()`es the precomputed `{gene_id}.json` gene-view blob (Phase-4 cache build). No WASM. Hot path only. | **1** (single blob GET) | frontend fetch |
| `wasm-gcs-duckdb` | DuckDB-WASM over the browser-tuned Parquet (Phase-2 export) on GCS. `SELECT … WHERE contig=? AND pos BETWEEN ?` with row-group/statistics pruning over HTTP Range reads. Handles the ad-hoc region tail. | **3–5** (footer-size → footer/stats → column chunks) | DuckDB-WASM wiring |

## Files

| Role | Path |
|------|------|
| Browser harness (both variants + Resource-Timing collection) | `frontend/src/wasm/duckdb.ts` |
| Harness page entry / window.__benchHarness install | `frontend/src/wasm/benchHarnessMain.ts`, `frontend/bench-harness.html` |
| Playwright driver + SQLite writer | `benchmark/playwright.ts` |
| Orchestration (axis-3 step after axis 1/2) | `benchmark/run.ts` (`--axis3`) |
| Bucket CORS (standalone) | `infra/cors.json` (also applied by `infra/main.tf` `google_storage_bucket.export`) |

## Bucket layout (export bucket, CORS-enabled)

```
gs://gnomad-bench-export/
  cache/variants/{gene_id}.json        # GeneVariantsResponse { gene, variants, total }  ← wasm-gcs-cached
  parquet/{scale}/variants.parquet     # sorted (contig,pos), ~100k-row groups           ← wasm-gcs-duckdb
```

HTTPS form the browser reads:
`https://storage.googleapis.com/gnomad-bench-export/cache/variants/{gene_id}.json` and
`https://storage.googleapis.com/gnomad-bench-export/parquet/{scale}/variants.parquet`.

## CORS (prerequisite for browser-origin Range reads)

DuckDB-WASM can only assemble Range chunks if the bucket exposes `Content-Range`,
`Accept-Ranges`, `Content-Length`, `Content-Encoding`; `MaxAgeSeconds=86400` caches
the preflight OPTIONS so it is not paid per query. This is already encoded in
`infra/main.tf` (the `export` bucket's `cors {}` block) and mirrored in
`infra/cors.json` for the non-terraform / verification path:

```bash
gcloud storage buckets update gs://gnomad-bench-export --cors-file=infra/cors.json
gcloud storage buckets describe gs://gnomad-bench-export --format='value(cors_config)'  # verify
```

## Metrics & the SQLite contract

The page collects, per query: wall time, in-browser decode time, the one-time WASM
module init, and the raw `performance.getEntriesByType('resource')` samples for the
fetches that query fired. The Node driver aggregates these (RTT count, network
span, payload bytes) and writes into the **existing** Phase-5 `requests`/`runs`
columns — it adds no columns. The Phase-6 dashboard "End-to-End Client Latency"
figure (`frontend/src/charts/EndToEndBars.tsx` via `selectors.endToEndLatency`)
reads these names directly:

| `requests` column | meaning |
|-------------------|---------|
| `rtt_count` | number of HTTP Range/blob round-trips (the headline axis-3 number) |
| `network_rtt_ms` | network portion of latency = `latency_wall_ms − wasm_decode_ms` (so the hot bar's two segments sum to wall) |
| `wasm_decode_ms` | in-browser decode/compute (JSON.parse for cached; DuckDB query exec for duckdb) |
| `wasm_init_ms` | **one-time** WASM module init, stamped on duckdb measured rows, `NULL` on the no-WASM cached arm; the chart draws it as a separate "init 1×" bar, never folded into hot latency |
| `latency_wall_ms`, `payload_bytes`, `query_type`, `query_class` | as for every other tier |

`runs` rows carry `tier='client-wasm'`, `arm ∈ {wasm-gcs-cached, wasm-gcs-duckdb}`,
`schema_width='browser-minimal'`, `cache_mode='on'`, `target_concurrency=1`
(single headless browser, single-flight).

**Honest decomposition (HUMAN GATE):** `network_rtt_ms` is the network *span* of a
query (last `responseEnd − first requestStart`), not the *sum* of the parallel
column-chunk fetch durations (which would double-count). The dependent
footer→stats→data floor that bounds latency is reported separately as `rtt_count`.

## Framing — why axis 3 is charted only beside axis 2

Comparing a browser→GCS query (axis 3) to a warm in-zone API→DB query (axis 1) is
an apples-to-oranges trap: axis 3 has no server hop and is only comparable to a
full client round-trip. The dashboard therefore charts axis 3 **exclusively
alongside axis 2 (live prod / rust-stack)** under "End-to-End Client Latency,"
with the one-time WASM init shown as a separate greyed bar. The Playwright run is
in the bucket's zone, so its RTT baseline is best-case (a remote user pays more);
this zone is disclosed in the `runs.notes` and must be stated wherever axis-3
figures are published.

## Build-first validation (this PR)

No browser, no GCS, no real data. `benchmark/selftest.ts` exercises the full
aggregate→SQLite→export path with a deterministic `SyntheticMetricSource`:

```bash
cd benchmark && npm run typecheck && npm run selftest   # sections [10]/[10b]
cd ../frontend && npm run typecheck && npm run selftest  # EndToEndBars consumes the rows
```

The synthetic source emits plausible Resource-Timing samples (1 for cached, 4 for
duckdb) so the contract checks are real: `network_rtt_ms + wasm_decode_ms ==
latency_wall_ms`, cached = 1 RTT / no init, duckdb = ≥3 RTT / init populated, and
the dashboard selector renders populated bars.

## Execution (final pass)

Deferred to the single human-gated end-to-end pass — needs the CORS bucket
populated (Phase 4 ingest: Parquet + `{gene_id}.json` blobs) and a browser in-zone.

1. **Verify CORS** on the populated bucket:
   `gcloud storage buckets update gs://gnomad-bench-export --cors-file=infra/cors.json`
   then a real cross-origin Range probe (`curl -H 'Range: bytes=0-15' -H 'Origin: https://x' …`
   returns `206` with `Content-Range`). *(Deferred acceptance: real Range fetch succeeds.)*
2. **Serve the harness page** (built dashboard or `vite preview`) reachable from the
   in-zone runner, e.g. `https://<host>/bench-harness.html`.
3. **Install Playwright** on the in-zone VM: `npm i -D playwright && npx playwright install chromium`.
4. **Run** the axis-3 step (either standalone or folded into the main runner):

   ```bash
   # standalone:
   node --experimental-strip-types benchmark/playwright.ts \
     --execute --scale subset \
     --harness-url   https://<host>/bench-harness.html \
     --cache-base-url https://storage.googleapis.com/gnomad-bench-export/cache/variants \
     --parquet-url   https://storage.googleapis.com/gnomad-bench-export/parquet/subset/variants.parquet \
     --db results/bench.sqlite

   # or via the main runner (after axis 1/2):
   node --experimental-strip-types benchmark/run.ts --scale subset --execute --axis3 \
     --axis3-harness-url    https://<host>/bench-harness.html \
     --axis3-cache-base-url https://storage.googleapis.com/gnomad-bench-export/cache/variants \
     --axis3-parquet-url    https://storage.googleapis.com/gnomad-bench-export/parquet/subset/variants.parquet
   ```

5. **Re-export + chart**: `cd frontend && npm run export-results && npm run build` —
   the "End-to-End Client Latency" figure now shows the two client-wasm arms.

**Deferred acceptance checks (need real data/infra):**
- Real cross-origin Range fetch returns `206` (CORS actually works end-to-end).
- **DuckDB-WASM oracle:** the rows `wasm-gcs-duckdb` returns for a region must equal
  the server `duckdb` arm's rows for the same region (same Parquet, same predicate)
  — the authoritative correctness check. Mismatch ⇒ a Parquet-schema/predicate-column
  drift (`contig`/`pos`) against the genohype export; fix before trusting the timing.
- Confirm the in-zone RTT baseline is disclosed wherever axis-3 figures appear.
