# gnomad-bench

Benchmark harness comparing DB backends for a gnomAD-style variant-browser API.
Arms are benchmarked as one Cloud Run service **per arm** (`infra/cloudrun.tf`,
`var.api_arms`), each launched against its own `config/<arm>.toml` from the export
bucket. Scales: `smoke` (chr21 slice) → `subset` (chr21+22) → `full` (gnomAD v4).

## E2E loop — `scripts/bench.sh`

Run **outside a restricted sandbox** (needs gcloud/terraform auth + `terraform
-chdir=infra init` once). Reads/writes `results/bench.sqlite`.

```bash
scripts/bench.sh e2e --scale smoke     # up → sweep → export (one shot)
cd frontend && npm run dev             # browse (reads public/benchmark-data.json)
```

Subcommands (all take `--scale smoke|subset|full`, default `smoke`):
- `up` — sync `infra/configs/*.toml` to the bucket, build+push image, `terraform apply -var-file=<scale>.tfvars`.
- `sweep [--arms a,b]` — read `terraform output api_uris`, run `benchmark/run.ts` once per arm at its own URL, **serially**.
- `export` — `bench.sqlite` → `frontend/public/benchmark-data.json`.
- `e2e [--load] [--down] [--arms …]` — `up → [load] → sweep → export → [down]`.
- `urls` / `down` — print per-arm URLs / `terraform destroy`.

`--load`/`--down` are OFF by default: a warm cycle reuses standing DB VMs; teardown
is destructive (kills DB VMs → next cold cycle must re-ingest via `scripts/ingest.sh`).

## Rules & gotchas

- **First `up` is destructive**: it deletes the old single `gnomad-bench-api` service and creates 11 per-arm ones (CR names are immutable — unavoidable, one-time).
- `full` scale requires `--i-understand-full-cost` (it's the major spend).
- No `run.ts` change is needed for new arms — add the arm to `var.api_arms` (with its `config/<arm>.toml`) and to `benchmark/run.ts` `DEFAULT_ARMS`.
- `scripts/smoke-sweep.sh` is DEPRECATED (old single-service model) — use `bench.sh sweep`.
- Ingest (`scripts/ingest.sh`) defaults to **dry-run**; pass `--execute` to load. Its gcs-cache blob build uses the genohype spot pool.
- Validate scripts without running: `bash -n scripts/bench.sh`.
