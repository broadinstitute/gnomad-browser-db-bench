# gnomad-bench — Design

Benchmark Elasticsearch replacements for the gnomAD browser datastore, with a reproducible results
contract and reviewable figures as the deliverable. This document records the experiment rationale
and target methodology; the status matrix in [`README.md`](README.md) is the source of truth for what
has and has not been validated.

## Implementation boundary

This repository implements the TypeScript runner, SQLite contract, dashboard, ingest orchestration,
and Terraform/Cloud Run topology. The shared Rust API and `VariantBackend` implementations are a
public dependency in
[`broadinstitute/gnomad-browser-lite/backend`](https://github.com/broadinstitute/gnomad-browser-lite/tree/main/backend).
Eleven server configurations exercise seven backend families through one API image. The two
browser-direct variants are a separate client-side axis, not additional server databases.

## Core principle: one API, many backends

Every server datastore answers the **same** Rust REST API so the API layer remains fixed while the
specified datastore, schema-width, and cache variables change. The API uses Browser Lite's
`VariantBackend` trait (methods include gene, search, region, variant-detail, and streaming queries).
The public implementation includes DuckDB, ClickHouse, Hail/GCS, Elasticsearch, Postgres, tiered,
and materialized-cache adapters.

**Confounder controls (decided in review):**
- **API cache bypass.** The shared API's 500MB `moka` cache (`gnomad-browser-lite/backend/src/main.rs`)
  is bypassed during benchmarks via `?no_cache=true` injected by the runner. (Cache-on can be a
  separate, explicitly-labeled dimension later.)
- **Split timing.** The trait's methods must return per-layer stats so we separate `db_query_ms` from
  `deserialization_ms` (else Rust's fast `serde_json` masks real DB latency). Recorded per request:
  `api_route_ms → db_query_ms → deserialize_ms → serialize_ms → payload_bytes`.
- **ES client parity.** Use `elasticsearch`-rs with a connection-pool size matched to prod's
  `Bottleneck` concurrency (`graphql-api/src/elasticsearch.ts`), but **no** queue in the Rust client
  for axis 1 — rely on axum concurrency limits so saturation behavior is comparable across arms.

A later **axis 2** compares the new Rust+datastore stack end-to-end against the live production
Node+GraphQL+Elasticsearch stack (`browser-ecosystem/gnomad-browser`).

## Experiment matrix

### Single-store arms (target design: each holds full gnomAD v4 behind the shared Rust API)

| Arm | Store | Notes |
|-----|-------|-------|
| `es` | Elasticsearch | **Baseline**. 1 shard per vCPU; strict `value.*` doc mapping to match prod. |
| `clickhouse` | ClickHouse | Existing backend; genohype `export clickhouse`. |
| `duckdb` | DuckDB over Parquet | Existing backend; embedded/in-process. |
| `postgres-json` | Postgres | JSONB wide-table, composite B-tree `(contig,pos)`, list-partitioned by contig. |
| `postgres-typed` | Postgres | Same loaded database, with browser-list fields projected into typed columns for the query path. |
| `hail-gcs` | Hail tables on GCS, direct | Existing `hail.rs`; no duplicate datastore ingest, reads the public source tables, and measures GCS fetch + decode. |

### Tiered arms (hot/cold interval routing — the novel result)

Both route by interval containment using an in-memory `rust-lapper` tree loaded at startup from the
gnomAD genes table (`DEFAULT_GENES_PATH` in `hail.rs`). A query 100% contained in a hot interval →
fast tier; otherwise → cold tier for the **entire** region (no API-layer scatter/gather — reading the
whole Hail block beats merging Postgres + Parquet streams). gnomAD v4 records are unified (each carries
both `exome.freq` and `genome.freq` — see the COALESCE in `duckdb.rs`), so the split is purely
region-based, not a callset/table split.

| Arm | Fast tier (Postgres) | Cold tier | Design footprint estimate (not validated at full scale) |
|-----|----------------------|-----------|----------------------------------------|
| `tiered-cds` | CDS + splice bounds (~1.5% genome, ~15M variants) | Hail-GCS | ~50GB. Gene-views fall to cold; proves lowest-cost variant-lookup tier. |
| `tiered-genebody` | gene bodies + introns + 10kb buffer (~45% genome, ~360M) | Hail-GCS | ~1TB. Gene-views stay hot; tests whether a half-size DB is worth the complexity. |

### Materialized-cache arm (`gcs-cache`) — "the database is a cache of responses"

No query engine. The browser hot set is *enumerable* (~20k protein-coding genes) and releases are
infrequent, so we precompute the full gene-view API response for every gene once (offline, from GCS
Hail via `genohype export cache-build`) and serve gene-views as an O(1) lookup. **Coverage: genes only**; arbitrary
regions, search, and variant-by-id fall through to GCS-cold (`hail-gcs`). This generalizes
gnomad-browser's production `JSON_CACHE_LARGE_GENES` file cache (and axaou's derived top-tables) to
all genes. Tests the hypothesis: *for gnomAD's gene-dominated pattern, does a materialized cache over
GCS beat every database on cost-per-query at equal hot-path latency?*

| Sub-variant | Store | Notes |
|-------------|-------|-------|
| `gcs-cache-mem` | gene blobs loaded into RAM at startup | fastest hot path; RAM sized to cache (~tens of GB) |
| `gcs-cache-file` | gene blobs as objects on GCS / local-SSD | no RAM pressure, CDN-able; per-hit blob GET |
| `gcs-cache-lazy` | moka warm-on-demand over Hail-GCS | first hit cold→GCS, rest warm (≈ current browser-lite behavior) |

**Methodology nuance:** for all other arms the API cache is *bypassed* to isolate the datastore. For
`gcs-cache` the cache **is** the system under test, so we measure *with* it: cold = cache-miss → GCS
Hail; warm = cache-hit.

**Bifurcated reporting (fairness):** a genes-only cache structurally cannot answer the tail, so we
never average across the whole workload. The dashboard splits results into **cacheable (gene-views)**
— O(1) lookup vs DB query latency — and **uncacheable (ad-hoc region/search/variant-by-id)** — where
the cache falls back to `hail-gcs` baseline latency. This frames the cache as a hot-path topology
optimization, not a universal DB replacement.

### Axis 3 — browser-direct / client-side topology (`wasm-gcs`)

The logical extreme of the GCS direction: **no API server and no server-side datastore** — the browser
queries object storage directly over HTTP Range requests. Object storage is the only backend; cost is
~$0 compute. Two variants:

| Variant | Mechanism | New code |
|---------|-----------|----------|
| `wasm-gcs-cached` | Browser `fetch()`es the precomputed `{gene_id}.json` blobs (from the `gcs-cache` build) directly from GCS — **no WASM**. Hot path only. | ~none (frontend fetch) |
| `wasm-gcs-duckdb` | **DuckDB-WASM** over Parquet on GCS: `SELECT … WHERE contig=? AND pos BETWEEN ?` runs in-browser with row-group/statistics pruning over Range reads. Handles ad-hoc region/search. Reuses the existing Parquet export. | DuckDB-WASM wiring in the frontend |

Rejected: compiling genohype-core to WASM to query raw Hail directly — requires rewriting the decoder's
blocking-I/O layer to async-fetch, porting the bespoke index/codec stack to WASM, and owning the format;
buys nothing over DuckDB-WASM here since we already export Parquet (see chat 102 for the full caveat).

**RTT profile (the headline axis-3 metric):** `wasm-gcs-cached` = **1 RTT** (single blob GET);
`wasm-gcs-duckdb` = **3–5 RTTs** (footer-size → footer/row-group stats → overlapping column chunks;
column fetches parallelize but the footer→stats→data dependency bounds the floor).

**Bucket prerequisites:** CORS on the export bucket must expose `Content-Range`, `Accept-Ranges`,
`Content-Length`, `Content-Encoding` (else DuckDB-WASM can't assemble chunks) with
`MaxAgeSeconds=86400` to cache the preflight OPTIONS. Parquet must be sorted by `(contig,pos)` with
**~100k-row row groups** (large enough that footer stays small, small enough that a 10kb region doesn't
drag huge column chunks) — a browser-tuned variant of the `duckdb`-arm export.

**Methodology & framing:** not an axis-1 arm (no shared API). Benchmarked from a **headless browser
(Playwright)** in the bucket's GCP zone (RTT-bound baseline), using the W3C Performance Resource Timing
API to capture Range-read count + durations, `wasm_decode_ms`, one-time `WASM_init_ms`, and
`transferSize`, written to the shared SQLite results DB flagged `tier='client-wasm'`. To avoid an
apples-to-oranges trap, the dashboard charts axis 3 **only alongside axis 2** under **"End-to-End
Client Latency,"** with the one-time WASM init cost shown separately from hot-query latency — making
the "$0 server compute paid in network round-trips" tradeoff explicit.

## Experimental dimensions & run matrix

Beyond the arm/axis choice, three dimensions are swept (not a full cartesian product — see DoE note):

1. **Scale stage** `{subset, full}`. **Subset** = chr21+chr22: run the *entire* benchmark (all arms,
   all axes) here first to validate the harness end-to-end, debug, and produce preliminary figures
   cheaply. **Full** = complete gnomAD v4: the publication run, only for arms that pass subset
   validation. (This is the "small-interval vs genome-wide" staging — it wraps everything, not just
   Phase 0 sizing.)

2. **Caching** `{off, on}`. Caching is a *studied variable*, not just a confounder. `off` = `?no_cache`
   (datastore-isolated, the axis-1 default). `on` = API `moka` warm — quantifies the **marginal value
   of a cache in front of each backend** (a cache helps a slow store far more than a fast one; this is
   itself a result). The `gcs-cache` arm is the cache-as-database extreme of this axis.

3. **Schema width** `{full, browser-minimal}`. The gnomAD v4 **exomes** sites HT is 17 top-level fields
   but **~238 scalar leaves** (huge nested `vep`, `info`, `histograms`); prod ES stores ~all of it. A
   `browser-minimal` projection stores only the ~20–30 leaves the browser API actually returns (locus,
   alleles, display-population `freq`, top consequences, `rsid`, `filters`, key `in_silico_predictors`).
   genohype already supports projection in the decoder, so both are cheap to produce. Hypothesis: width
   barely affects query latency for **columnar** stores (ClickHouse/Parquet/DuckDB read only needed
   columns) but strongly affects **document/row** stores (ES fetches/decompresses the whole `_source`;
   Postgres-JSONB de-TOASTs the whole blob) — and dominates disk footprint + ingest time everywhere.
   This directly tests the prod practice of "store the whole document in ES."

**Design of experiments (keep it tractable):** a cartesian product across eleven server
configurations, the separate client-side axis, two larger scale stages, cache mode, schema width,
cold/warm state, and five concurrency levels is too large. Instead: sweep **width** and **caching** at
**subset** scale across all server arms to find the interesting interactions; at **full** scale run
the **browser-minimal + cache-off** configuration for the headline cross-arm comparison, plus
targeted cache-on and full-width runs only where subset results justify them. The executable cell
planning is in `benchmark/run.ts`; the complete larger-scale campaign has not yet been validated.

## Database schemas & models

- **Elasticsearch:** loader reproduces the prod mapping exactly (`elasticsearch_export.py`,
  `datasets_config.py`). Docs nest under `value.*`; `locus.position` mapped as **integer** (Lucene BKD
  trees for range queries); shard count = VM vCPU count.
- **Postgres:** single wide table `variants (contig TEXT, pos INT, variant_id TEXT, ref TEXT, alt TEXT,
  data JSONB) PARTITION BY LIST (contig)`; composite B-tree `(contig,pos)` for region/gene, B-tree/Hash
  on `variant_id` for point lookups. No GIN (the browser does no arbitrary JSON filtering).

## Data ingest (genohype — no Dataproc/Spark)

genohype reads Hail tables directly from GCS with projection + index seeks
(`genohype/core/src/hail_adapter.rs`) and exports to ClickHouse / BigQuery / Parquet today. A loader is
a thin per-backend layer: **schema → DDL/mapping, batch rows → HTTP/COPY**, distributed by
`genohype-pool`'s `TaskHandler` (as `gnomad-lr/src/pool.rs` does for ClickHouse).

- **ClickHouse / Parquet(DuckDB) / BigQuery:** already exist (`genohype/core/src/export/*`).
- **Postgres (new):** `export postgres` — create the partitioned JSONB table, stream via `COPY`/`sqlx`.
- **Elasticsearch (new):** `export elasticsearch` — port only the ~100 lines of Hail→ES type-mapping
  from `data-pipeline/.../elasticsearch_export.py`, generate the index mapping, stream docs to `_bulk`
  (same shape as `ClickHouseInserter`, `gnomad-lr/src/clickhouse.rs:44-143`; ~90% reused). No
  Dataproc/Spark/connector JAR. `--shards` parameter.

**Ingest flow:** spot pool workers extract Hail → write intermediate Parquet/NDJSON to GCS; the
on-demand DB VM bulk-loads from GCS to its local-SSD. Capture ingest wall-clock + on-disk footprint
per arm (reuse the `IngestMetrics` pattern, `gnomad-lr/src/loader/mod.rs`).

## Benchmark methodology

### Cold vs warm (no VM stop — preserves local-SSD)
1. Isolate/stop the API instance.
2. `sync; echo 3 > /proc/sys/vm/drop_caches` on the DB VM.
3. Clear DB internals: ES `POST /_cache/clear`; ClickHouse `SYSTEM DROP MARK CACHE; SYSTEM DROP
   UNCOMPRESSED CACHE`; Postgres `systemctl restart postgresql` (clears `shared_buffers`); GCS is
   uncacheable.
4. Fire **exactly one** request, record latency.

### Warm + concurrency sweep
Concurrency 1 / 10 / 50 / 100 / 250. Discard first 10 requests (JIT/query-plan warmup). Report
**median, p95, p99** (never mean). Capture per-layer timing + payload bytes + VM CPU/RAM/IO samples.

### Workload (targeted to production query shapes)
Mirrors production query categories: variant-by-id, region, gene, and gene/variant search. The smoke
inputs were verified in the loaded interval; subset/full seeds and weights still require review
against the intended access pattern. Coverage is a planned category but has no runner endpoint yet.

### Axis 2 (planned live-production validation)
Compare new Rust stacks vs the live Node+GraphQL+ES stack at **low** concurrency (N=1,3,5) from the
**same GCP zone** as prod. Isolate server processing by subtracting transfer time
(`latency − payload_bytes/bandwidth`). Honest caveat: this includes the Rust-vs-Node API-layer
difference — axis 1 is the datastore-isolated comparison; axis 2 is the real-world end-to-end number.

## Infrastructure (Terraform)

- **Project / network:** project `gnomadev`, but gnomad-bench manages its **own** VPC + subnet
  (`gnomad-bench-vpc` / `gnomad-bench-subnet`, with Cloud NAT for egress) in `infra/network.tf` —
  self-contained, not borrowing the shared `gnomad-v4-dev` network.
- **Compute:** profile-specific shapes: small `e2` VMs without local SSD for smoke, one local SSD on
  `n2` VMs for subset, and larger `n2-standard-16` / `n2-highmem-16` shapes for the unvalidated full
  profile. The larger profiles use local SSD to avoid network-disk IOPS becoming the bottleneck.
- **Spot/on-demand split:** *spot* for genohype pool workers (untimed extract/format); *on-demand* for
  the DB instances that host the timed axis-1/axis-2 runs (zero preemption, no CPU-steal noise).
- **Staging first:** verify smoke, then size chr21+chr22 before committing to full-dataset VMs.

## Sizing and cost
The intended method extrapolates full-genome size from a chromosome subset using **per-chromosome
variant counts** rather than base pairs and records measured versus estimated values explicitly.
Smoke-scale footprints exist for only part of the matrix; subset/full footprints and cost estimates
remain unvalidated and must not be presented as measured production costs.

## Implementation map

The original numbered phases are now represented by the following public code boundaries:

- **Sizing and ingest orchestration:** `docs/phase0-sizing.md`, `scripts/ingest.sh`, and
  `benchmark/record-footprint.ts` implement the staged commands and SQLite footprint contract. The
  paid cloud path remains human-gated and depends on neighboring Genohype and Browser Lite checkouts.
- **Shared API and backend adapters:** implemented in Browser Lite rather than forked here. This
  repository owns the eleven TOML configurations under `infra/configs/` and launches one API service
  per configuration.
- **Infrastructure:** `infra/` contains the VPC, bucket, database-VM, Cloud Build, and per-arm Cloud
  Run resources for smoke, subset, and full profiles. CI does not apply cloud resources.
- **Runner:** `benchmark/run.ts` writes the `runs`, `percentiles`, and `requests` contract in
  `benchmark/schema.sql`; `benchmark/selftest.ts` validates it against a local mock API.
- **Dashboard:** `frontend/` exports SQLite to JSON, renders the figure set and validity panel, and
  self-tests the numerical transforms and server-side render.
- **Browser-direct axis:** `benchmark/playwright.ts` and `frontend/src/wasm/` implement the measurement
  path and are covered by synthetic tests. A real browser/GCS result has not yet been validated.

The backend-code-home decision is resolved: generally useful adapters stay in
[`broadinstitute/gnomad-browser-lite`](https://github.com/broadinstitute/gnomad-browser-lite), while
this repository owns benchmark-specific workloads, orchestration, infrastructure, result contracts,
and figures.

## Public source references

- Shared API and backend adapters:
  [`broadinstitute/gnomad-browser-lite/backend`](https://github.com/broadinstitute/gnomad-browser-lite/tree/main/backend)
- Hail reader, exports, and pool tooling:
  [`broadinstitute/genohype`](https://github.com/broadinstitute/genohype)
- Production browser query reference:
  [`broadinstitute/gnomad-browser`](https://github.com/broadinstitute/gnomad-browser)
- Executable benchmark methodology: [`benchmark/run.ts`](benchmark/run.ts),
  [`benchmark/schema.sql`](benchmark/schema.sql), and [`docs/phase5-runner.md`](docs/phase5-runner.md)
