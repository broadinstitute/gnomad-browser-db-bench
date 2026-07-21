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

## Validation and execution status

The runner and its SQLite contract are implemented and validated against
synthetic local fixtures without cloud access. A preliminary smoke-scale cloud
execution has also exercised the configured server arms, but it did not run all
cold-cache and equivalence-oracle gates and is not a production comparison. No
real-result artifact is published; the CI smoke is synthetic and its temporary
database is deleted. Subset/full execution,
high-concurrency validation, axis-2 production comparison, and real axis-3
browser measurements remain deferred.

### Validate locally (no infra)

```bash
cd benchmark
npm ci               # exact versions from package-lock.json
npm run typecheck    # tsc --noEmit, clean
npm run selftest     # broad synthetic acceptance suite
npm run smoke        # one tiny fixed workload → verified temporary SQLite contract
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
  for `es`/`postgres-json`) — see `fullScaleCells()`.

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

## Cloud execution (human-gated)

The cloud path has been exercised at preliminary smoke scale, but the final
validity campaign remains deferred. It requires billable GCP infrastructure,
loaded database arms, appropriate IAM, and the public neighboring Browser Lite,
Genohype, and fastVEP checkouts used by `scripts/build-api-image.sh`. Run timed
measurements from the benchmark zone and review the Terraform plan and cost
before every apply.

### HUMAN GATE — validity sign-off (STOP before any FULL-scale run)

Before promoting subset → full, a human must sign off that:

1. **The cold protocol is legitimate** — `cold_assert_pass = 1` across the
   subset's single-concurrency cells (cold genuinely beats warm; no silently-warm
   arm).
2. **The workload is representative** — review every `workloads/*.json` seed and
   weight against the intended access pattern. The smoke workload uses inputs
   verified in its loaded interval; the larger workloads remain representative
   placeholders and need explicit review, including a large-gene tail case.
3. **The axis-2 comparison is fair and non-impacting** — concurrency ≤ 5,
   transfer time subtracted, and the Rust-vs-Node API-layer confound is stated in
   the writeup. Confirm prod was not measurably impacted.
4. **Subset validation is green** — all subset cells produced sane percentiles and
   the equivalence oracle passed for every promoted arm.

### Staged commands

The supported deployment driver reads the per-arm URL map from Terraform and
times arms serially so shared databases are not benchmarked concurrently.

```bash
# 1) Cheapest infrastructure/API/runner check on the ~1 Mb smoke interval.
# This default path does not load data, tear down VMs, execute cold-cache SSH,
# or run the equivalence oracle.
scripts/bench.sh e2e --scale smoke

# 2) After explicit subset provisioning/ingest, run the larger matrix and real
# cold-cache commands. Environment variables set the sweep dimensions.
WIDTHS=browser-minimal,full \
CACHES=off,on \
CONCURRENCY=1,10,50,100,250 \
WARMUP=10 MEASURE=100 \
scripts/bench.sh sweep --scale subset --execute

# --- HUMAN GATE: validity sign-off (above) before full scale ---

# 3) Full profile. Both provisioning and runner execution require the cost ack.
scripts/bench.sh up --scale full --i-understand-full-cost
WIDTHS=browser-minimal CACHES=off CONCURRENCY=1,10,50,100,250 \
WARMUP=10 MEASURE=100 \
scripts/bench.sh sweep --scale full --i-understand-full-cost --execute
scripts/bench.sh export --scale full
```

`scripts/bench.sh sweep` currently supplies `--no-oracle`; therefore these
commands do **not** by themselves satisfy the equivalence-oracle gate. Run and
record the corresponding Browser Lite backend oracle tests at the exact API
revision before treating a cell as valid. Integrating that cross-repository
check into the one-shot driver remains unfinished. Axis-2 production traffic
and real axis-3 browser/GCS execution are separate, low-impact human-gated runs;
they are not part of the ordinary `e2e` command.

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
