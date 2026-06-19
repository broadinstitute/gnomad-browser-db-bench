# Phase 5 — Workload Runner

The benchmark orchestrator that sweeps the DoE matrix against the shared Rust
`VariantBackend` API, executes the cold-cache protocol, drives concurrency
sweeps, and persists rigorous percentile metrics to SQLite for the Phase 6
dashboard and the Phase 7 axis-3 harness.

| File | Purpose |
|------|---------|
| `benchmark/run.ts` | Orchestrator: CLI, DoE cell planning, cold protocol, concurrency engine, percentile math, split-timing parse, axis-2 transfer subtraction, equivalence-oracle gate, SQLite writes. |
| `benchmark/schema.sql` | SQLite results store — the durable cross-phase contract (`runs` / `percentiles` / `requests`). |
| `benchmark/mockapi.ts` | Synthetic local API for fixture validation (cold/warm gap, `Server-Timing`, `x-cache`, `?no_cache`, bandwidth blob). **Dev/test only.** |
| `benchmark/selftest.ts` | Synthetic-fixture acceptance suite (no real data/infra). |
| `workloads/{smoke,subset,full}.json` | Query-mix seeds (weights + gene/region/variant/search inputs) per scale. |

Runtime: Node ≥ 22.5 (uses the built-in `node:sqlite` + global `fetch`; **no
native deps**). TypeScript is type-checked with `tsc` and run via Node's
strip-types mode.

## Build-first scope (this phase)

Per the execution plan, everything is **built and validated against synthetic
local fixtures only** — no cloud, no real gnomAD data, no timed runs. The real
timed benchmark is a single human-gated final pass (below). What's deferred is
explicitly called out under *Execution (final pass)* and *Deferred acceptance*.

### Validate locally (no infra)

```bash
cd benchmark
npm install          # typescript + @types/node (dev only)
npm run typecheck    # tsc --noEmit, clean
npm run selftest     # spins up the mock API + a temp SQLite, asserts every acceptance check
```

The self-test exercises, end-to-end: percentile / Little's-law / split-timing
math; weighted workload apportionment; the cold protocol **verifiably clearing
caches** (asserts `cold_ms > warm_median_ms`); warmup-discard; `?no_cache`
injection (`x-cache == bypass` on cache-off, `moka-hit` on cache-on); achieved
concurrency ≈ target; `p50 ≤ p95 ≤ p99`; and axis-2 transfer subtraction
(`adjusted_server_ms ≤ latency_wall_ms`). All results are read back out of the
SQLite schema.

## Methodology (what the runner enforces)

- **Cold-cache protocol + assertion.** Before the lowest-concurrency cell of each
  `(arm, width, cache)`, the runner SSHes to `gnomad-bench-${scale}-db-${arm}`
  (same VM-naming convention as `scripts/ingest.sh`) and clears OS + DB caches:
  `sync; echo 3 > /proc/sys/vm/drop_caches`, plus per-arm `systemctl restart
  postgresql` / ClickHouse `SYSTEM DROP MARK CACHE; SYSTEM DROP UNCOMPRESSED
  CACHE` / ES `POST /_cache/clear`. It then fires **one cold** request and a warm
  probe burst and asserts `cold_ms > warm_median_ms × ratio` (default 1.2). A
  failure is logged loudly and recorded (`cold_assert_pass = 0`) — proving the
  cold number is legitimate, not a silently-warm cache. **No VM stop** (preserves
  local-SSD data; on-demand VMs are not preempted).
- **Warmup discard.** The first `--warmup` (default 10) requests of every sweep
  are tagged `warmup` and excluded from percentile math (recorded for audit).
- **Percentiles only, never mean.** Nearest-rank p50/p95/p99 over wall latency,
  plus the DB-only split (`db_query_ms`) and JSON `deserialize_ms` from the
  `Server-Timing` header, so the datastore is isolated from Rust's fast serde.
- **Achieved concurrency.** Little's law `L = Σ(latency)/wall`, recorded per cell
  and checked against the target to prove the client/network didn't bottleneck.
- **Cache as a studied variable.** `--caches off,on`: `off` appends
  `?no_cache=true` (datastore-isolated, axis-1 default); `on` measures the moka
  cache ceiling per backend. `gcs-cache-*` arms keep the cache **on** during the
  cold probe because the cache *is* the system under test.
- **Equivalence oracle.** Before each arm at scale, re-runs
  `cargo test --package backend oracle_<arm>_vs_duckdb` and **halts** on mismatch
  (invalid results must never be benchmarked). Skip with `--no-oracle`.
- **Axis 2 (live prod).** `--axis2` runs prod + the Rust stack at low concurrency
  only (`1,3,5`) to avoid impact, calibrates in-zone bandwidth from a known
  static object, and subtracts transfer time
  (`adjusted_server_ms = wall − payload/bytes_per_ms`).
- **DoE staging.** `smoke → subset → full`. Subset runs the full factorial
  (arms × widths × caches × concurrencies). `full` runs only the headline
  (`browser-minimal × off`) + targeted cells (`minimal × on`, and full-width×off
  for `es`/`postgres`) — see `fullScaleCells()`.

## SQLite results contract (read by Phase 6 + 7)

`runs` (one row per DoE cell) carries the axes (`tier`, `scale`, `arm`,
`schema_width`, `cache_mode`, `target_concurrency`), the achieved load, the cold
audit (`cold_ms`, `warm_median_ms`, `cold_assert_pass`), and the oracle verdict.
`percentiles` carries per-`query_type` distributions plus a `query_class`
(`cacheable` | `uncacheable`) for the gcs-cache arm's bifurcated reporting.
`requests` carries every raw request (incl. axis-3 `rtt_count` / `wasm_*`
columns, NULL until Phase 7 populates `tier='client-wasm'`).

## Deferred acceptance (needs real data/infra — final pass only)

These cannot pass with fixtures and are verified in the final pass:

- **Real cold-protocol timing** against loaded DBs (the assertion firing on real
  ES/Postgres/ClickHouse, not the mock). For `gcs-cache-*`, "cold" = cache-miss;
  on real runs force it by restarting the API process (drops the in-mem cache),
  since SSH `drop_caches` doesn't apply to a GCS-backed cache.
- **The equivalence oracle** actually compiling/running against live connection
  strings (`oracle_<arm>_vs_duckdb` must exist in the backend test suite).
- **Achieved == target at high concurrency** (100/250) on real VMs.
- **Axis-2 non-impact** confirmation against live prod + a real in-zone GCS blob.
- **Real figures / row-count reconciliation** (owned by Phase 4 + Phase 6).

## Execution (final pass)

> Deferred until all phases (1–7) are built and synthetic validation is green.
> Requires real GCP infra (Phase 3 `terraform apply`) and loaded DBs (Phase 4
> ingest). Run from a VM/Cloud-Shell **in the benchmark's zone** as the bench SA.

### HUMAN GATE — validity sign-off (STOP before any FULL-scale run)

Before promoting subset → full, a human must sign off that:

1. **The cold protocol is legitimate** — `cold_assert_pass = 1` across the
   subset's single-concurrency cells (cold genuinely beats warm; no silently-warm
   arm).
2. **The workload is representative** — `workloads/*.json` seeds are replaced with
   real gnomAD gene/variant/region lists weighted to prod access patterns
   (incl. a large gene for the tail), not the placeholder seeds shipped here.
3. **The axis-2 comparison is fair and non-impacting** — concurrency ≤ 5,
   transfer time subtracted, and the Rust-vs-Node API-layer confound is stated in
   the writeup. Confirm prod was not measurably impacted.
4. **Subset validation is green** — all subset cells produced sane percentiles and
   the equivalence oracle passed for every promoted arm.

### Staged commands

```bash
cd benchmark
API=$(cd ../infra && terraform output -raw api_uri)

# 1) Smoke — cheapest end-to-end harness check on a ~1 Mb region.
npm run run -- --scale smoke --api "$API" --execute \
  --db ../results/bench.sqlite

# 2) Subset — full factorial on chr21+chr22 (surfaces width×cache×backend).
npm run run -- --scale subset --api "$API" --execute \
  --arms es,clickhouse,duckdb,postgres,hail-gcs,tiered-cds,tiered-genebody,gcs-cache-mem,gcs-cache-file,gcs-cache-lazy \
  --widths browser-minimal,full --caches off,on \
  --concurrency 1,10,50,100,250 --db ../results/bench.sqlite

# --- HUMAN GATE: validity sign-off (above) before the next command ---

# 3) Full — headline publication run (gated).
npm run run -- --scale full --i-understand-full-cost --api "$API" --execute \
  --db ../results/bench.sqlite

# 4) Axis 2 (live prod) — low concurrency, transfer-subtracted, non-impacting.
PROD_GRAPHQL=https://gnomad.broadinstitute.org/api
GCS_BLOB=https://storage.googleapis.com/gnomad-bench-export/calib/10mb.bin
npm run run -- --scale subset --api "$API" --execute --axis2 \
  --prod-url "$PROD_GRAPHQL" --bandwidth-url "$GCS_BLOB" \
  --axis2-concurrency 1,3,5 --db ../results/bench.sqlite
```

### Post-run acceptance checks

```bash
sqlite3 ../results/bench.sqlite \
  "SELECT arm,cache_mode,target_concurrency,achieved_concurrency,cold_assert_pass
   FROM runs WHERE tier='axis1' ORDER BY arm;"
```

- `achieved_concurrency` within ~10% of `target_concurrency`.
- No `cold_assert_pass = 0` on single-concurrency cells.
- `oracle_pass = 1` for every promoted arm.
- In `requests`, `db_query_ms + deserialize_ms ≈ latency_wall_ms` minus network
  transit (sanity on the split timing).
