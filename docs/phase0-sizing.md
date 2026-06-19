# Phase 0 — Sizing Probe & Projection Extrapolation

Status: **draft / awaiting human gate** (browser-minimal field list + VM shapes/disk need user
approval before the full probe run and before provisioning Phase-3 infra).

This document defines (1) how the chr21+chr22 sizing probe extrapolates to full-genome
disk/RAM per arm, and (2) the proposed `browser-minimal` field list and VM shapes that the
extrapolation feeds. Cells marked **[probe]** are filled from the actual subset run; everything
else is published data or a stated prior.

---

## 1. Inputs

### Published gnomAD v4 variant totals

| Callset | Variants (pass filters) | Source |
|---------|-------------------------|--------|
| v4 **exomes** (730,947 samples) | 62,901,592 SNVs + 6,189,261 indels = **69,090,853** | gnomAD v4.0 release notes |
| v4 **genomes** (76,215 samples, = v3.1 genomes) | **≈ 759,302,267** | gnomAD v3.1 release |
| Browser **unified index** (dedup union exomes ∪ genomes) | **≈ 786 M** (plan with ~800 M as upper bound) | DESIGN.md ("~800M") |

The browser serves the *unified* v4 record (each carries both `exome.freq` and `genome.freq` —
the COALESCE in `gnomad-browser-lite/backend/src/backend/duckdb.rs`), so the count that sizes
the genome-wide arms (`es`, `clickhouse`, `duckdb`, `postgres`, `hail-gcs`) is the **union ≈ 800 M**.
The `tiered-cds` fast tier and `gcs-cache` arm are sized separately (see §4).

### Subset definition

`subset = chr21 + chr22`. The probe loads exactly this slice into each store at **both** widths
(`full`, `browser-minimal`) and records on-disk bytes + the decoded variant count.

### Subset → full multiplier (per-chromosome variant counts, NOT base-pairs)

gnomAD genome variant density tracks **accessible sequence length**, not raw chromosome length, so
we extrapolate by variant count. chr21 and chr22 are the two smallest autosomes:

| Chrom | Length (GRCh38, Mb) | Est. share of autosomal variants |
|-------|---------------------|----------------------------------|
| chr21 | 46.7 | ~1.6% |
| chr22 | 50.8 | ~1.7% |
| **chr21+chr22** | **97.5** | **≈ 3.3%** |

⇒ planning multiplier **M ≈ 30×** (1 / 0.033). The **exact** multiplier is computed post-probe as
`M = N_full / N_subset[probe]`, since `N_full` is published (above) and `N_subset` is measured.
Length-based M is only a pre-probe planning figure. Caveat: chr21/chr22 are slightly more
gene-dense than the genome average, so the coding/exome subset slightly over-represents coding
variants — this matters for the `tiered-cds` and exome arms, not the genome-wide arms.

---

## 2. Extrapolation formula (per arm × width)

```
bpv(arm, width)        = subset_bytes[probe](arm, width) / N_subset[probe]      # bytes per variant
full_bytes(arm, width) = N_full(arm) × bpv(arm, width)
```

`N_full` is the union ≈ 800 M for genome-wide arms; the per-arm overrides in §4 apply for the
tiered/cache arms. Compression and width effects are captured entirely inside the *measured*
`bpv`, so no separate compression coefficient is assumed — the priors below are only expectations
to sanity-check the probe.

---

## 3. Expected full-genome footprint per arm (PRIORS — validate against [probe])

Genome-wide arms at `N_full ≈ 800 M`. `full` priors are from DESIGN §"Sizing & cost"; the
`browser-minimal` column applies the hypothesis (drop `vep`/`info`/`histograms`, the bulk of the
~238 leaves).

| Arm | Store / codec | `full` size | `browser-minimal` size | Width-sensitivity hypothesis |
|-----|---------------|-------------|------------------------|------------------------------|
| `clickhouse` | ZSTD columnar | ~500 GB | ~250–350 GB | disk ↓ moderately; **query latency ~flat** (reads only needed columns) |
| `duckdb` | Parquet ZSTD | ~500 GB | ~250–350 GB | same as ClickHouse |
| `es` | Lucene, `best_compression` | ~1.5–2 TB | ~0.4–0.6 TB | **strong**: `_source` fetch/decompress of whole doc → big latency + disk win from narrowing |
| `postgres` | JSONB + TOAST | ~2 TB+ | ~0.5–0.7 TB | **strong**: de-TOAST of whole blob per row → big latency + disk win |
| `hail-gcs` | Hail on GCS (zero-ingest) | $0 ingest (source on GCS) | n/a (decode-time projection only) | width affects *decode* time, not storage |

`bpv` priors (full width): ClickHouse/DuckDB ≈ 625 B/variant; ES ≈ 1,875–2,500 B/variant;
Postgres ≈ 2,500+ B/variant.

### Subset expectation (what the probe should produce)

`N_subset ≈ 800 M × 0.033 ≈ 26 M variants`. So e.g. ClickHouse subset full-width ≈ 26 M × 625 B
≈ **16 GB**; ES subset full-width ≈ **49–65 GB**; Postgres subset full-width ≈ **65 GB+**. These are
the numbers to check the **outputs parse / row count == source** acceptance against.

---

## 4. Tiered & cache arm sizes (separate `N_full`)

| Arm | Hot-set variant count | `full` size prior | `browser-minimal` size prior |
|-----|-----------------------|-------------------|------------------------------|
| `tiered-cds` (Postgres) | ~1.5% genome ≈ 12–15 M | ~30–50 GB | ~10–15 GB |
| `tiered-genebody` (Postgres) | ~45% genome ≈ 360 M | ~900 GB–1 TB | ~250–350 GB |
| `gcs-cache` (~20k genes, gene-view blobs) | ≈ 20k objects | ~60 GB total / ~60 GB RAM for `-mem` | ~20–30 GB (minimal payload) |

`gcs-cache-mem` RAM footprint drives its VM shape (§5).

---

## 5. NVMe fit & proposed VM shapes  ⚠️ HUMAN GATE — requires approval

Local-SSD on GCP attaches in 375 GB units, up to 24 × 375 GB = **9 TB** per VM. Every full-dataset
arm fits (largest is Postgres full-width ~2 TB+ and `tiered-genebody` ~1 TB).

| Arm(s) | Proposed VM | RAM | Local-SSD | Rationale |
|--------|-------------|-----|-----------|-----------|
| `clickhouse`, `duckdb` | `n2-standard-16` | 64 GB | 4 × 375 = 1.5 TB | ~500 GB data + headroom; columnar, RAM-light |
| `es` | `n2-highmem-16` | 128 GB | 8 × 375 = 3 TB | 1.5–2 TB index; large OS page cache helps Lucene |
| `postgres`, `tiered-*` | `n2-highmem-16` | 128 GB | 8 × 375 = 3 TB | 2 TB+ JSONB; `shared_buffers` + page cache |
| `gcs-cache-mem` | `n2-highmem-16` | 128 GB | — | ~60 GB blobs resident in RAM |
| `gcs-cache-file` / `hail-gcs` | `n2-standard-16` (or Cloud Run) | 64 GB | 1 × 375 (file) | per-hit blob GET / direct GCS |
| genohype **pool workers** (ingest, cache-build) | `n2-standard-16` **spot** | 64 GB | — | untimed extract/format → GCS intermediates |

All **timed** DB VMs are **on-demand** (no preemption / CPU-steal); only the untimed pool workers
and this sizing probe run on **spot** (per DESIGN spot/on-demand split).

---

## 6. `browser-minimal` field list  ⚠️ HUMAN GATE — requires approval

Defined canonically in `genohype/core/src/projection.rs` as `BROWSER_MINIMAL_FIELDS`. Derived from
the columns the browser backend actually reads (`gnomad-browser-lite/backend/src/backend/duckdb.rs`):

**Kept (top-level, each in full):**
`locus`, `alleles`, `variant_id`, `rsids`, `caid`, `exome`, `genome`, `joint`,
`transcript_consequences`, `in_silico_predictors`, `coverage`

- region/list view reads `locus`, `alleles`, `rsids`, `variant_id`, `exome.freq`, `genome.freq`,
  `transcript_consequences[*]` (consequence/gene/hgvs/lof).
- detail view additionally returns the whole `exome`/`genome`/`joint` structs (all
  population-stratified frequencies), `caid`, `in_silico_predictors`, `coverage`.

**Dropped (the bulk of the ~238 leaves):** raw `vep` array, VCF `info` struct, quality
`histograms` struct, and any other top-level field not listed above.

Note: gnomAD v4 **exomes** and **genomes** sites tables differ in which of these top-level fields
exist (e.g. `coverage` may be a separate joined table). `Projection::browser_minimal()` is strict
(errors on an absent field); `Projection::browser_minimal_present_in(schema)` intersects the
allowlist with a concrete table schema for robust extraction across both.

---

## 7. Acceptance checklist (Phase 0)

- [x] Projection supports a strict inclusion-list for `browser-minimal`
      (`SchemaWidth`, `BROWSER_MINIMAL_FIELDS`, `Projection::browser_minimal*`) — unit-tested.
- [ ] **[probe]** Projection runs for both `full` and `browser-minimal` on chr21+chr22.
- [ ] **[probe]** Output row count == source (projection narrows columns only — never drops rows;
      asserted by `test_browser_minimal_keeps_kept_drops_rest`, validated end-to-end on real data).
- [ ] **[probe]** Outputs parse (Parquet/ClickHouse readable).
- [x] Extrapolation (per-chromosome counts → full-genome size per arm) — this document.
- [ ] **[gate]** Browser-minimal field list approved by user.
- [ ] **[gate]** VM shapes / disk approved by user.
