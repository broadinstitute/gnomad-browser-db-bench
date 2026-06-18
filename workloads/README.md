# Workloads

Query-mix definitions driving the benchmark, weighted to production gnomAD-browser access patterns
(see `DESIGN.md` → Workload). Each query type mirrors a prod Elasticsearch query pattern:

- `variant_by_id` — hot path, single-document term lookup
- `region` — range query on `locus.position`
- `gene` — gene_id term + exon ranges (include a large gene, e.g. *TTN*)
- `search` — gene/variant text/prefix search
- `coverage` — coverage track over a region

Query inputs (gene IDs, variant IDs, regions) are seeded from real gnomAD lists so the workload is
representative. Format TBD in Phase 5 (likely TOML, following `axaou-rust/.../loadtest.toml`).
