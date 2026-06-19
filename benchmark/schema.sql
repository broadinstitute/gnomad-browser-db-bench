-- gnomad-bench — Phase 5 results store (SQLite).
--
-- This schema is the durable cross-phase contract: the Phase 5 runner (run.ts)
-- WRITES it; the Phase 6 dashboard (frontend/src/pages/Benchmark.tsx) and the
-- Phase 7 axis-3 Playwright harness (benchmark/playwright.ts) READ/WRITE it.
-- Keep column names stable — the dashboard queries them by name.
--
-- Design follows axaou-rust/axaou-server/src/loadtest/db.rs (runs + request_records
-- + a writer that batches inserts), extended for this benchmark's needs:
--   * split timing (db_query_ms vs deserialize_ms, from the API `Server-Timing` header),
--   * the cold-cache protocol audit (did cold actually beat warm?),
--   * the DoE cell axes (scale / arm / width / cache / concurrency / tier),
--   * axis-2 transfer-time subtraction, and
--   * axis-3 (client-wasm) RTT/decode columns so Phase 7 lands in the same tables.
--
-- One SQLite file per results store (results/bench.sqlite, gitignored). Applied
-- idempotently at runner startup (CREATE TABLE IF NOT EXISTS).

PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- runs — one row per measured DoE cell.
--
-- A "cell" is a single (tier, scale, arm, schema_width, cache_mode,
-- target_concurrency) point. The cold protocol, oracle pass/fail, and
-- achieved-vs-target concurrency are recorded here as the validity audit trail.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS runs (
    id                     TEXT PRIMARY KEY,             -- per-cell id (suite_id + cell index)
    suite_id               TEXT NOT NULL,                -- groups every cell of one runner invocation
    created_at             TEXT NOT NULL,                -- ISO-8601 UTC

    -- DoE axes ---------------------------------------------------------------
    tier                   TEXT NOT NULL,                -- axis1 | axis2 | client-wasm
    scale                  TEXT NOT NULL,                -- smoke | subset | full
    arm                    TEXT NOT NULL,                -- es|postgres|clickhouse|duckdb|hail-gcs|
                                                         --   tiered-cds|tiered-genebody|gcs-cache-mem|...|
                                                         --   prod (axis2) | wasm-gcs-cached|wasm-gcs-duckdb (axis3)
    schema_width           TEXT NOT NULL,                -- full | browser-minimal
    cache_mode             TEXT NOT NULL,                -- off (?no_cache) | on (moka warm)
    target_concurrency     INTEGER NOT NULL,

    -- achieved load ----------------------------------------------------------
    achieved_concurrency   REAL,                         -- Little's law: sum(latency_s)/wall_s
    throughput_rps         REAL,
    wall_secs              REAL,
    n_measured             INTEGER NOT NULL DEFAULT 0,
    n_warmup_discarded     INTEGER NOT NULL DEFAULT 0,
    n_errors               INTEGER NOT NULL DEFAULT 0,

    -- cold-cache protocol audit ---------------------------------------------
    cold_protocol_ran      INTEGER NOT NULL DEFAULT 0,   -- bool: drop_caches/restart issued
    cold_ms                REAL,                         -- latency of the single cold request
    warm_median_ms         REAL,                         -- median of the warm probe burst
    cold_assert_pass       INTEGER,                      -- bool: cold_ms > warm_median_ms * ratio
    cold_assert_ratio      REAL,                         -- observed cold_ms / warm_median_ms

    -- result-equivalence oracle audit ---------------------------------------
    oracle_ran             INTEGER NOT NULL DEFAULT 0,
    oracle_pass            INTEGER,                      -- bool (null if not run)

    -- axis-2 calibration -----------------------------------------------------
    bandwidth_bytes_per_ms REAL,                         -- measured in-zone, for transfer subtraction

    -- provenance -------------------------------------------------------------
    api_url                TEXT,
    git_sha                TEXT,
    status                 TEXT NOT NULL DEFAULT 'completed', -- completed | aborted | skipped
    notes                  TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_suite ON runs(suite_id);
CREATE INDEX IF NOT EXISTS idx_runs_cell  ON runs(scale, arm, schema_width, cache_mode, target_concurrency);

-- ---------------------------------------------------------------------------
-- percentiles — aggregated latency distribution per (run, query_type).
--
-- Percentiles are computed by the runner (nearest-rank, NEVER mean) and stored
-- here so the dashboard reads them directly. `query_class` carries the
-- cacheable/uncacheable split that the gcs-cache arm's honest reporting needs
-- (gene-views are cacheable; region/search/variant-by-id are not).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS percentiles (
    run_id             TEXT NOT NULL REFERENCES runs(id),
    query_type         TEXT NOT NULL,                    -- gene-view | region-100kb | variant-by-id | search | ...
    query_class        TEXT NOT NULL,                    -- cacheable | uncacheable
    n                  INTEGER NOT NULL,

    -- wall-clock latency (ms)
    p50_ms             REAL,
    p95_ms             REAL,
    p99_ms             REAL,
    min_ms             REAL,
    max_ms             REAL,

    -- datastore-only latency (ms) from Server-Timing `db` — isolates DB from JSON
    p50_db_ms          REAL,
    p95_db_ms          REAL,
    p99_db_ms          REAL,
    p50_deserialize_ms REAL,                             -- median JSON deserialize cost

    -- axis-2 transfer-subtracted server time (ms); NULL for axis-1
    p50_adjusted_ms    REAL,
    p95_adjusted_ms    REAL,
    p99_adjusted_ms    REAL,

    mean_payload_bytes REAL,

    PRIMARY KEY (run_id, query_type)
);

CREATE INDEX IF NOT EXISTS idx_percentiles_run ON percentiles(run_id);

-- ---------------------------------------------------------------------------
-- requests — every individual request (cold, warmup, measure) for deep dives.
--
-- Raw rows let the dashboard re-derive distributions, box plots, and stacked
-- DB-vs-decode bars, and let us audit that warmups were discarded and that
-- ?no_cache was actually honored (cache_header == 'bypass' on cache-off cells).
-- The axis-3 columns (rtt_count … wasm_init_ms) are NULL for server arms and
-- populated by the Phase 7 Playwright harness for tier='client-wasm'.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS requests (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id             TEXT NOT NULL REFERENCES runs(id),
    seq                INTEGER NOT NULL,                 -- order within the run
    query_type         TEXT NOT NULL,
    query_class        TEXT NOT NULL,                    -- cacheable | uncacheable
    phase              TEXT NOT NULL,                    -- cold | warmup | measure
    status_code        INTEGER,
    error              INTEGER NOT NULL DEFAULT 0,

    latency_wall_ms    REAL,                             -- client-observed wall time
    db_query_ms        REAL,                             -- Server-Timing `db`
    deserialize_ms     REAL,                             -- Server-Timing `deserialize`
    payload_bytes      INTEGER,
    cache_header       TEXT,                             -- x-cache: bypass | miss | moka-hit

    -- axis-2
    transfer_ms        REAL,                             -- payload_bytes / bandwidth_bytes_per_ms
    adjusted_server_ms REAL,                             -- latency_wall_ms - transfer_ms

    -- axis-3 (client-wasm), Phase 7
    rtt_count          INTEGER,
    network_rtt_ms     REAL,
    wasm_decode_ms     REAL,
    wasm_init_ms       REAL
);

CREATE INDEX IF NOT EXISTS idx_requests_run   ON requests(run_id);
CREATE INDEX IF NOT EXISTS idx_requests_phase ON requests(run_id, phase);

-- ---------------------------------------------------------------------------
-- arm_footprints — per-arm disk / RAM / ingest / $ for the dashboard's
-- disk-and-cost table (Phase 6).
--
-- This is NOT produced by the runner — it is the durable home for the numbers
-- Phase 4 ingest records ("Disk footprint recorded: `df -h` on each DB VM's
-- local-SSD … feeds the DESIGN disk/$ table" — docs/phase4-ingest.md) and the
-- Phase 0 sizing extrapolation. The table lives here because schema.sql is the
-- single cross-phase SQLite contract; Phase 4's `--execute` final pass INSERTs
-- one row per (arm, scale, schema_width); the Phase 6 dashboard READs it for the
-- disk/cost figure. Built additively (CREATE TABLE IF NOT EXISTS) so adding it
-- never disturbs an existing results DB. Until the final pass populates it, the
-- dashboard simply shows an empty footprint table (it degrades gracefully).
--
-- monthly_cost_usd is the storage+compute estimate for the arm's steady-state
-- serving shape (e.g. on-demand DB VM + local-SSD, or $0-compute object storage
-- for hail-gcs / gcs-cache-file / wasm-*). disk_bytes is the on-disk footprint
-- of the loaded store (the headline cost-driver); ram_bytes is the resident set
-- the arm needs to serve its hot path (e.g. gcs-cache-mem holds all blobs in RAM).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS arm_footprints (
    arm              TEXT NOT NULL,                  -- es|postgres|…|gcs-cache-mem|wasm-gcs-duckdb
    scale            TEXT NOT NULL,                  -- smoke | subset | full
    schema_width     TEXT NOT NULL,                  -- full | browser-minimal
    measured_at      TEXT,                           -- ISO-8601 UTC (null = Phase-0 estimate)
    is_estimate      INTEGER NOT NULL DEFAULT 0,     -- bool: 1 = extrapolated (Phase 0), 0 = measured (Phase 4)

    disk_bytes       INTEGER,                        -- on-disk footprint of the loaded store
    ram_bytes        INTEGER,                        -- resident RAM needed to serve the hot path
    ingest_secs      REAL,                           -- wall-clock ingest/cache-build time
    n_variants       INTEGER,                        -- rows/docs loaded (reconciliation aid)
    cache_blob_count INTEGER,                        -- gcs-cache arms: #{gene_id}.json blobs built

    vm_type          TEXT,                           -- e.g. n2-standard-16, n2-highmem-16, or '—' ($0-compute)
    monthly_cost_usd REAL,                           -- steady-state storage+compute estimate
    notes            TEXT,

    PRIMARY KEY (arm, scale, schema_width)
);
