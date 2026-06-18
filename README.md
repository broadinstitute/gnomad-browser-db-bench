# gnomad-bench

Benchmark harness for evaluating **Elasticsearch replacements** for the gnomAD browser datastore.

Every candidate datastore is queried through a **single shared Rust REST API** (the `VariantBackend`
trait ported from `gnomad-browser-lite`) so the datastore is the only variable. A Rust workload runner
drives identical query mixes against each arm, captures per-layer timing, and writes results to a
SQLite/Parquet store that a TypeScript + Visx dashboard renders into publication-quality figures.
Infrastructure is Terraform-managed; data ingest uses the `genohype` toolkit + `genohype-pool`.

See [DESIGN.md](./DESIGN.md) for the full architecture, experiment matrix, metrics plan, and phases.

## Layout

| Dir | Purpose |
|-----|---------|
| `backend/` | Shared Rust REST API (`VariantBackend` trait + ES/ClickHouse/DuckDB/Postgres/Hail-GCS/Tiered impls) and the benchmark workload runner |
| `frontend/` | TypeScript + Visx results dashboard |
| `terraform/` | Per-arm VM + Cloud Run provisioning (one module, swap `db_type`) |
| `workloads/` | Query-mix definitions (variant-by-id, region, gene, search, coverage) weighted to prod access patterns |
| `results/` | Benchmark output (SQLite/Parquet), consumed by the dashboard |
| `docs/` | Methodology, sizing notes, figure specs |

## Status

Scaffold + design. Implementation proceeds via the multi-phase `flow` plan in
`notebooks/genohype-eco/workspaces/genohype/plans/rolling/` (design chat → phased impl).
