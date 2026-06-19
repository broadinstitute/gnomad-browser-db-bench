# Phase 4 — Full-dataset ingest & cache build

This phase hydrates every benchmark arm's datastore and materializes the
`gcs-cache` gene-view blobs. It spans this repo plus the shared toolkit:

| Piece | Location |
|-------|----------|
| Orchestrator | `gnomad-bench/scripts/ingest.sh` |
| Cache builder (blob producer) | `genohype/core/src/export/cache_builder.rs` |
| Cache-build CLI (invoked by the orchestrator) | `genohype export cache-build` (`genohype/cli/src/commands/export/cache_build.rs`) |
| Genes-table loaders | `genohype/core/src/export/{postgres,elasticsearch}.rs` + CLI `genes-postgres` / `genes-elasticsearch` |
| Cache backend (blob consumer) | `gnomad-browser-lite/backend/src/backend/gcs_cache.rs` |

## Pinned cross-phase contracts

These are the integration points that would otherwise only surface at the final
run, so they are pinned by code + tests now:

1. **Cache blob = full `GeneVariantsResponse`** (`{ gene, variants, total }`), not a
   bare `Vec<Variant>`. One shape serves three consumers: the `gcs-cache` backend
   (`get_variants` → `.variants`, `get_gene` → `.gene`), and the Phase-7 axis-3
   browser-direct reader (needs `.gene`). Guarded by:
   - `gcs_cache.rs` tests `blob_contract_round_trips`, `parse_blob_accepts_genohype_wire_format`,
     `get_gene_served_from_mem_cache`;
   - `cache_builder.rs` test `blob_serializes_to_pinned_shape`.
   The blob's field mapping mirrors `hail.rs::extract_variant` / `extract_gene`
   (shared `genomic::extract` primitives). **Known parity caveat:** the cache
   builder leaves `gene.constraint = None` (the live `HailBackend::get_gene`
   populates it from a separate constraint map) — see the final-pass oracle below.

2. **Genes table / index** — the `postgres` and `es` arms answer `get_gene` /
   `get_gene_by_symbol` / `search_genes` against a separate genes table the
   variants loaders do **not** create. The Phase-4 genes loaders close that gap:
   - Postgres `genes (gene_id, gencode_symbol, chrom, start, stop, strand,
     canonical_transcript_id, data JSONB)` — `data` carries the api-shaped
     `transcripts` the backend reads as `data->'transcripts'`.
   - ES `genes_grch38` index — `gene_id` / `symbol_upper_case` terms +
     `search_terms` prefix, api-shaped gene under `_source.value`.
   The gene mapping is reused from `cache_builder::extract_gene` (single source of
   truth). Guarded by the `postgres`/`elasticsearch` genes unit tests.

## Build & synthetic validation (done — no real data/infra)

- `cargo test -p genohype-core --features "postgres elasticsearch" export::` — cache
  builder + genes loaders (DDL, mapping, COPY/bulk encoding, blob shape).
- `cargo test --bin backend gcs_cache` — blob contract + cache routing.
- `cargo build -p genohype-cli --features "postgres elasticsearch"` — `cache-build`,
  `genes-postgres`, `genes-elasticsearch` subcommands wired.
- `bash -n scripts/ingest.sh` + `./scripts/ingest.sh --scale smoke` (dry-run).

## Execution (final pass)

Deferred to the single end-to-end pass after all phases are built. Requires real
GCP infra and real gnomAD data; not run during the build. The cache build invokes
the `genohype export cache-build` CLI directly (step 3), so there is no separate
pool-worker image to build and no gnomad-lr dependency — only the shared genohype
toolkit. (For full-scale ~20k-gene parallelism, shard `--gene-ids-file` across
several invocations/VMs, or add a `build_cache` worker to genohype.)

Staged smoke → subset → full. Each stage:

```bash
cd infra && terraform apply -var scale_profile=<smoke|subset|full>
# (build + push the API image first)
./scripts/ingest.sh --scale <smoke|subset|full> --execute        # add --i-understand-full-cost for full
```

What `--execute` actually does, per stage:

1. **genes load** — `genohype export genes-postgres` / `genes-elasticsearch` on the
   postgres/es DB VMs (HT pulled from GCS → local DB), region-filtered by scale.
2. **variants load** — `genohype export {postgres,elasticsearch,clickhouse}` on each
   DB VM + `export parquet` (browser-tuned: ~100k-row groups, sorted `(contig,pos)`)
   to the CORS export bucket for the duckdb / wasm-gcs-duckdb arms.
3. **cache build** — enumerate gene_ids for the scale and run `genohype export
   cache-build … --gene-ids-file`, writing one `{gene_id}.json` blob per gene to
   `gs://<export>/cache/variants/`.
4. **verify** — see acceptance checks below.

### Acceptance checks (deferred — need loaded data)

- **Per-arm row reconciliation:** `loaded == source` and no chromosome missing.
  Compare `genohype query <HT> <interval> --count` against `psql SELECT count(*)`,
  ES `_count`, and `clickhouse-client SELECT count(*)` per arm.
- **Disk footprint recorded:** `df -h` on each DB VM's local-SSD (validates the
  Phase-0 ES/Postgres/ClickHouse extrapolation; feeds the DESIGN disk/$ table).
- **Cache blob count == gene count:** `gsutil ls '<cache_prefix>/*.json' | wc -l`
  equals `genohype query <GENES_HT> <interval> --fields gene_id --count`.
- **Sample blobs checksummed vs a live query:** the differential oracle
  `oracle_gcs_cache_vs_hail` (`gnomad-browser-lite/backend/src/oracle.rs`) with
  `ORACLE_GCS_CACHE_DIR` pointed at the built blobs — the authoritative
  cache-vs-Hail equivalence check, including the `gene.constraint` parity item.

The **full** stage is the major spend and is gated twice: the `terraform apply`
profile bump and `ingest.sh`'s `--i-understand-full-cost` flag. Review subset
footprints before authorizing it.
