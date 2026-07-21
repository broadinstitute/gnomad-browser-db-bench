# gnomAD Browser Database Benchmark

[![CI](https://github.com/broadinstitute/gnomad-browser-db-bench/actions/workflows/ci.yml/badge.svg)](https://github.com/broadinstitute/gnomad-browser-db-bench/actions/workflows/ci.yml)

A research benchmark harness for comparing datastore configurations behind a
gnomAD-style variant-browser API. The harness holds the Rust API contract
constant, drives weighted query workloads, records raw requests and aggregate
percentiles in SQLite, and renders the results in a TypeScript + Visx dashboard.

This repository contains the workload runner, results contract, dashboard,
deployment configuration, and ingest orchestration. The shared Rust API and its
`VariantBackend` implementations live in
[`broadinstitute/gnomad-browser-lite`](https://github.com/broadinstitute/gnomad-browser-lite/tree/main/backend).

## Current status

The repository is a working smoke-scale research harness, not a scaffold. Its
local synthetic validation is reproducible from a clean checkout and does not
need cloud credentials. The cross-backend measurements remain preliminary and
must not be treated as a production datastore recommendation.

| Component | Implemented | Not yet established |
|---|---|---|
| Workload runner | TypeScript runner with deterministic weighted query sequencing, warmup discard, cache on/off cells, concurrency sweeps, split `Server-Timing`, cold-cache and equivalence-oracle hooks, and axis-2 transfer subtraction | A validated subset/full campaign; high-concurrency results; a single command that runs every real-data validity gate |
| Results contract | Versioned SQLite schema for runs, per-query percentiles, raw requests, arm footprints, errors, provenance, and client-WASM timing | A Parquet results writer; SQLite is the implemented results store |
| Dashboard | SQLite-to-JSON exporter, Visx figures, validity panel, synthetic fixture, SVG/PDF export, typecheck, build, and deterministic self-test | Reviewer-approved figures from a complete real-data campaign |
| Infrastructure | Terraform for the benchmark VPC, buckets, database VMs, and one Cloud Run service per configured server arm; guarded smoke/subset/full scripts | Credential-free cloud deployment from this repository alone; automated cloud applies in CI |
| Backend configurations | Eleven server-arm configurations over seven backend families, all launched through the same Browser Lite API image | Independent implementation of those backends in this repository; they remain a public cross-repository dependency |
| Browser-direct axis | Playwright/client-WASM harness and shared SQLite columns, tested with a deterministic synthetic source | A verified real GCS/browser run |

### Configured server arms

Terraform and `scripts/bench.sh` configure these eleven server arms:

- Elasticsearch: `es`
- ClickHouse: `clickhouse`
- DuckDB over Parquet: `duckdb`
- Postgres: `postgres-json`, `postgres-typed`
- direct Hail tables on GCS: `hail-gcs`
- tiered Postgres/Hail routing: `tiered-cds`, `tiered-genebody`
- materialized or lazy GCS cache: `gcs-cache-mem`, `gcs-cache-file`,
  `gcs-cache-lazy`

The two browser-direct experiments, `wasm-gcs-cached` and
`wasm-gcs-duckdb`, are recorded separately as `tier='client-wasm'`; they are not
server-arm database replacements.

## Local validation

Prerequisite: Node.js 22.5 or newer. These commands install only ordinary npm
dependencies and use synthetic fixtures; they do not access gnomAD cloud
infrastructure or run a paid benchmark.

```bash
./scripts/verify.sh
```

The script runs the same locked runner typecheck and self-test, tiny local
smoke benchmark, dashboard typecheck/self-test/build, and shell syntax checks as
CI. Component commands remain available when iterating on one surface:

```bash
npm --prefix benchmark ci
npm --prefix benchmark run typecheck
npm --prefix benchmark run selftest
npm --prefix benchmark run smoke

npm --prefix frontend ci
npm --prefix frontend run typecheck
npm --prefix frontend run selftest
npm --prefix frontend run build
```

To inspect the dashboard with its clearly labeled synthetic fixture:

```bash
npm --prefix frontend run dev
# http://localhost:5174
```

The runner executes TypeScript directly with Node's strip-types support, so it
has no separate emitted bundle. Its typecheck and self-test are the local build
gates.

## Data flow

```text
workloads/{smoke,subset,full}.json
                  │
                  ▼
       benchmark/run.ts ── HTTP ──► shared Rust VariantBackend API
                  │
                  ▼
          results/bench.sqlite
                  │
                  ▼
 frontend/scripts/export-results.ts
                  │
                  ▼
 frontend/public/benchmark-data.json ──► Visx dashboard
```

`benchmark/schema.sql` is the durable runner/dashboard contract. Parquet is
used as an input or backend storage format in some arms; benchmark results are
currently written to SQLite, not Parquet.

## Repository layout

| Path | Purpose |
|---|---|
| `benchmark/` | TypeScript runner, local mock API, deterministic acceptance tests, Playwright driver, and SQLite schema |
| `frontend/` | React + Visx dashboard, SQLite exporter, synthetic fixture, and dashboard self-tests |
| `infra/` | Terraform, per-arm API configurations, Cloud Build definition, and VM provisioning scripts |
| `scripts/` | Human-gated image build, ingest, deploy, sweep, export, and teardown orchestration |
| `workloads/` | Deterministic query mixes for smoke, subset, and full scales |
| `docs/` | Methodology, sizing, ingest, runner, dashboard, and browser-direct details |
| `results/` | Local real-run output; ignored by default and not a source file |

See [`DESIGN.md`](DESIGN.md) for the experiment rationale and
[`docs/phase5-runner.md`](docs/phase5-runner.md) for runner semantics.

## Cloud execution is a human-gated path

Cloud execution creates or updates billable GCP resources. Do not run it as a
local smoke test. The current image builder also expects public neighboring
checkouts at `../gnomad-browser-lite`, `../genohype`, and `../fastVEP`; the local
synthetic validation above has no such requirement.

After reviewing the project, region, buckets, image, Terraform plan, data
publication policy, and expected cost:

```bash
terraform -chdir=infra init
scripts/bench.sh e2e --scale smoke
```

By default, `--load` and `--down` are both off: existing database VMs are reused,
and teardown is destructive. Full scale is refused unless
`--i-understand-full-cost` is supplied. See [`CLAUDE.md`](CLAUDE.md) for the
operator loop and safety notes.

## Results and interpretation

The committed dashboard fixture is synthetic and exists only to test the
runner/dashboard contract. The deterministic CI smoke writes a temporary local
SQLite database and deletes it; its timings are not scientific results. No real
comparative result snapshot is published. Local real-run databases, WAL/SHM
files, logs, cloud state, credentials, and costly intermediate data are
intentionally ignored. Any future public result snapshot must include its
harness and API revisions, workload,
fixture and environment, exact command, error counts, omitted validity checks,
and enough caveats to prevent a smoke run from being read as a production
recommendation.

The remaining scientific gates include real cold-cache verification,
equivalence-oracle passes, representative workload review, subset-scale
validation, high-concurrency checks, and explicit review of any comparative
interpretation before publication.

## Contributing, conduct, and license

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for clean-checkout setup, extension
paths, result-publication requirements, and review expectations. Participation
is governed by the
[Broad Institute Code of Conduct](https://github.com/broadinstitute/.github/blob/main/CODE_OF_CONDUCT.md).
Repository administrators can review the non-automated
[GitHub settings checklist](docs/github-settings.md).

This project is licensed under the [MIT License](LICENSE).
