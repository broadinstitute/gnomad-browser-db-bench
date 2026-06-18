# gnomad-bench — Design

Benchmark Elasticsearch replacements for the gnomAD browser datastore, with publication-quality
data and figures as the deliverable.

## Core principle: one API, many backends

Every datastore answers the **same** Rust REST API so the datastore is the only variable. We reuse
the `VariantBackend` trait already implemented in
`gnomad-browser-lite/backend/src/backend/mod.rs` (methods: `get_gene`, `get_gene_by_symbol`,
`search_genes`, `get_variants(chrom,start,end,force_fallback)`, `get_variant_detail`,
`stream_variants`, `stream_variant_details`). Existing impls: `duckdb.rs`, `clickhouse.rs`,
`hail.rs`, `tiered.rs`. We add `elasticsearch.rs`, `postgres.rs`, and a **region-aware** tier router.

Backend selection is config-driven (`gnomad-browser-lite/backend/src/config.rs`,
`BackendConfig` enum, TOML `[backend] type = "..."`). The `Tiered` variant composes two backends
recursively — we extend it with coding/noncoding routing (see below).

This isolates the datastore from the API language. A **separate axis 2** (later) compares the new
Rust+datastore stack end-to-end against the live production Node+GraphQL+Elasticsearch stack
(`browser-ecosystem/gnomad-browser`).

## Experiment matrix

### Single-store arms (each holds full gnomAD v4, behind the shared Rust API)

| Arm | Store | Notes |
|-----|-------|-------|
| `es` | Elasticsearch | **Baseline**, sized to match. Loaded via new genohype `export elasticsearch`. |
| `clickhouse` | ClickHouse | Existing backend; loaded via genohype `export clickhouse`. |
| `duckdb` | DuckDB over Parquet | Existing backend; embedded/in-process, "no server" arm. |
| `postgres` | Postgres | New backend; range/GIN indexes on `(contig,pos)` / xpos. |
| `hail-gcs` | Hail tables on GCS, queried directly | Existing `hail.rs`; **zero-ingest** ($0 storage), measures cold GCS-fetch + decode latency. |

### Tiered arm (the AoU-style hot/cold strategy — most novel result)

| Arm | Fast tier (coding/exome) | Cold tier (noncoding/genome) |
|-----|--------------------------|------------------------------|
| `tiered` | **Postgres** (coding variants only, ~exome scale) | **Hail-on-GCS** (full genome, fetched on demand) |

Rationale: browser traffic is overwhelmingly gene/coding-centric; coding variants are a tiny
fraction of the ~2B+ genome variants. A hot exome store + cold GCS genome could be dramatically
cheaper at near-equal hot-path latency. The hypothesis under test: **does tiering beat a monolithic
store on cost-per-query for real gnomAD-browser access patterns?**

**New work for tiering:** the existing `TieredBackend` routes by *result-presence* (fast empty →
fallback). We need a **region-aware router**: parse the requested region → test overlap against CDS
intervals → route coding regions to Postgres, noncoding to Hail-GCS. CDS/exon intervals are derived
from the gnomAD genes table (`gs://gcp-public-data--gnomad/.../gnomad.genes.GRCh38.GENCODEv39.pext.ht`).
axaou's two-tier (explicit `query_mode` + `storage_source` tracking in
`axaou-rust/axaou-server/src/variants/associations.rs:206-430`) is the reference; the difference is
our split is by genomic feature, not by p-value/significance.

## Data ingest (genohype — no Dataproc/Spark)

genohype reads Hail tables directly from GCS with projection + index seeks
(`genohype/core/src/hail_adapter.rs`) and already exports to ClickHouse / BigQuery / Parquet.
A loader is a thin per-backend layer: **schema → DDL/mapping, batch rows → HTTP/COPY**, distributed
across worker VMs by `genohype-pool`'s `TaskHandler` (as `gnomad-lr/src/pool.rs` does for ClickHouse).

- **ClickHouse / Parquet(DuckDB) / BigQuery:** already exist (`genohype/core/src/export/*`).
- **Postgres:** new; follow the ClickHouse exporter pattern (Parquet → `COPY`, or batched INSERT).
- **Elasticsearch:** new `genohype/core/src/export/elasticsearch.rs` + `export elasticsearch` CLI.
  We do **not** reproduce the Hail→Dataproc→ES-connector pipeline. We:
  1. Port only the ~100 lines of **type-mapping** rules from
     `browser-ecosystem/gnomad-browser/data-pipeline/src/data_pipeline/helpers/elasticsearch_export.py`
     (Hail type → ES type; index settings: `best_compression`, `refresh_interval:-1` during load,
     shard count, `id_field=document_id`).
  2. Generate the ES index mapping from the table schema (`EncodedType`), `PUT` the index.
  3. Stream docs to the ES `_bulk` HTTP API in batches — the same shape as `ClickHouseInserter`
     (`gnomad-lr/src/clickhouse.rs:44-143`); reuse ~90%.
  Scope: ~1000 LOC total. Result: one ingest framework feeds every arm.

## Metrics & data collection

All arms share the Rust API, so the **per-layer breakdown is uniform** and recorded per request:

```
api_route_ms → backend_query_ms → decode_ms → serialize_ms → payload_bytes
```

(For `hail-gcs`, `backend_query_ms` cleanly captures GCS-fetch + Hail-decode — the cold-path cost.)

- **Single-query (not under load):** cold (caches cleared / first-hit) vs warm (repeated), per query type.
- **Under load:** concurrency sweep (1 / 10 / 50 / 100 / 250), reporting p50/p95/p99, throughput (qps),
  error rate, and the saturation knee.
- **Resource/cost:** CPU, RAM, disk IO sampled on each DB VM during runs (sysinfo, as genohype's
  benchmark feature already does); plus **disk footprint** and **$/month VM cost** per arm.
- **Ingest:** load wall-clock, index-build time, on-disk size (reuse `IngestMetrics` pattern from
  `gnomad-lr/src/loader/mod.rs`).
- **Storage:** results to SQLite (axaou loadtest DB pattern, `axaou-rust/.../src/loadtest/db.rs`) and/or
  Parquet; the dashboard reads these.

### Workload (weighted to prod access patterns)

Query types mirror the production ES query patterns
(`gnomad-browser/graphql-api/src/queries/variant-datasets/gnomad-v4-variant-queries.ts`):
variant-by-id (hot, term), region (range on `locus.position`), gene (term `gene_id` + range; include a
large gene like *TTN*), gene/variant search, coverage. Inputs seeded from real gene/variant lists.

## Benchmark app (TypeScript + Visx)

Forked from `gnomad-browser-lite/frontend` (React 19 + Visx + D3 + styled-components). Views:
latency-by-query-type (box plots per arm), latency-vs-concurrency curves, **stacked per-layer
"where the time goes" bars**, throughput/saturation, resource-utilization timelines, and a
disk/cost summary table. SVG/PDF export for publication figures.

## Infrastructure (Terraform, gnomadev, spot)

One parametrized module spinning up an arm: a DB VM (or none, for `hail-gcs`) + the shared Rust API
on Cloud Run, selected by `db_type`. References:
`browser-ecosystem/gnomad-browser/.grove-worktrees/gnomad-lr/deploy/terraform/lr-viewer/`
(ClickHouse VM + Cloud Run + VPC) and `axaou-rust/infra/` (clickhouse-vm, cloud-run, lb, MIG modules).

- **Project / network:** `gnomadev` / `gnomad-v4-dev` (same as `gnomad-lr/genohype.toml`), spot VMs.
- **Pool ingest:** `genohype-pool` on spot workers (see `genohype.toml`).
- **Phase 0 first:** size on a 1–2 chromosome subset to derive VM type / disk per arm before
  committing to full-dataset VMs.

## Phases (each ends in a working build)

0. **Sizing probe** — load 1–2 chromosomes into each store; extrapolate disk + RAM → pick VM types.
1. **Shared API + new backends** — add `elasticsearch.rs`, `postgres.rs`, and the region-aware tier
   router to the ported `VariantBackend` trait; verify all arms answer identical endpoints.
2. **genohype ES + Postgres loaders** — `export elasticsearch` (+ Postgres), pool-distributed.
3. **Terraform** — parametrized per-arm module (DB VM + Cloud Run API), `db_type` switch.
4. **Full-dataset ingest** — via pool; capture ingest time + disk footprint per arm.
5. **Workload runner** — cold/warm single-query + concurrency ramp + per-layer timing → results store.
6. **Dashboard** — TS/Visx figures with publication export.

## Key source references

- Shared API trait + backends: `gnomad-browser-lite/backend/src/backend/{mod,tiered,hail,clickhouse,duckdb}.rs`, `config.rs`
- Two-tier reference: `axaou-rust/axaou-server/src/variants/associations.rs`, `src/response.rs`
- Load harness: `axaou-rust/axaou-server/src/loadtest/`
- genohype export + Hail reader: `genohype/core/src/export/clickhouse.rs`, `core/src/hail_adapter.rs`
- ES type-mapping to port: `gnomad-browser/data-pipeline/src/data_pipeline/helpers/elasticsearch_export.py`, `datasets_config.py`
- Prod ES queries: `gnomad-browser/graphql-api/src/queries/variant-datasets/gnomad-v4-variant-queries.ts`, `src/elasticsearch.ts`
- Pool ingest pattern: `gnomad-lr/src/{pool,orchestrate,clickhouse}.rs`, `genohype.toml`
- Per-layer benchmark precedent: `gnomad-browser/.grove-worktrees/gnomad-lr/development/benchmark-haplotype.ts`
- Terraform: `gnomad-browser/.grove-worktrees/gnomad-lr/deploy/terraform/lr-viewer/`, `axaou-rust/infra/`
