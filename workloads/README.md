# Workloads

Query-mix definitions driving the benchmark, weighted to production gnomAD-browser access patterns
(see `DESIGN.md` → Workload). Each query type mirrors a prod Elasticsearch query pattern:

- `variant_by_id` — hot path, single-document term lookup
- `region` — range query on `locus.position`
- `gene` — gene_id term + exon ranges (include a large gene, e.g. *TTN*)
- `search` — gene/variant text/prefix search
- `coverage` — coverage track over a region

Query inputs (gene IDs, variant IDs, regions) are seeded from real gnomAD lists so the workload is
representative.

## Format (Phase 5)

One JSON file per scale: `smoke.json`, `subset.json`, `full.json`. The Phase 5 runner
(`benchmark/run.ts → loadWorkload`/`buildSequence`) reads these:

```json
{
  "scale": "subset",
  "weights": { "gene-view": 0.55, "region-100kb": 0.2, "variant-by-id": 0.15, "search": 0.1 },
  "queries": {
    "gene-view":     [{ "id": "ENSG00000142192", "label": "APP" }],
    "region-100kb":  [{ "region": "chr21-25000000-25100000" }],
    "variant-by-id": [{ "id": "21-25891796-G-A" }],
    "search":        [{ "q": "RUNX1" }]
  }
}
```

`weights` drive a deterministic largest-remainder apportionment across query types (reproducible —
no RNG). Entry fields map to the API contract: `gene-view → /api/gene/:id/variants` (cacheable),
`region-100kb → /api/region/:region`, `variant-by-id → /api/variant/:id`, `search → /api/search?q=`.

**The shipped seeds are representative placeholders for harness validation.** The final execution
pass (see `docs/phase5-runner.md`) replaces them with real gnomAD lists weighted to prod access
patterns, including a large gene for the tail. `coverage` is listed above but has no endpoint in the
current API and is omitted from the runner until one exists.
