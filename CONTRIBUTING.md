# Contributing to the gnomAD Browser Database Benchmark

Contributions that improve benchmark correctness, reproducibility, fixtures,
documentation, workload design, infrastructure safety, or the results dashboard
are welcome. This is pre-1.0 research software: changes must distinguish tested
behavior from planned methodology and must not turn preliminary measurements
into recommendations.

Participation is governed by the
[Broad Institute Code of Conduct](https://github.com/broadinstitute/.github/blob/main/CODE_OF_CONDUCT.md).

## Before opening a change

Small bug fixes, tests, and documentation corrections may go directly to a pull
request. Open an issue first for changes to:

- workload composition or production-traffic assumptions;
- the SQLite schema, percentile method, cache protocol, oracle, or validity gate;
- backend-arm definitions or cross-repository API contracts;
- Terraform resources, cloud permissions, or commands that can incur cost;
- public result data, figures, or comparative interpretation; or
- public interfaces consumed by another repository.

Do not run paid infrastructure merely to support a pull request. Synthetic and
static checks should establish code correctness first; maintainers must approve
the scope and expected cost of any cloud run separately.

Never include credentials, tokens, signed URLs, private bucket contents,
individual-level genomic data, internal cloud state, or other sensitive
information in an issue, fixture, log, result snapshot, or pull request. Public
fixtures must be synthetic or derived from explicitly public data with their
provenance documented.

## Clean-checkout setup

The ordinary development path requires Git and Node.js 22.5 or newer. It needs
no cloud credentials or sibling repositories.

```bash
git clone https://github.com/broadinstitute/gnomad-browser-db-bench.git
cd gnomad-browser-db-bench
./scripts/verify.sh
```

This installs exact versions from the two npm lockfiles and runs the runner
checks, tiny local smoke benchmark, dashboard checks/build, and shell syntax
validation. None of these commands contacts benchmark infrastructure.

Terraform contributors should additionally install Terraform 1.5.7 and run:

```bash
terraform -chdir=infra fmt -check -recursive -diff
terraform -chdir=infra init -backend=false -input=false
terraform -chdir=infra validate
```

Cloud execution is a separate human-gated path. It requires GCP tooling and the
public neighboring `gnomad-browser-lite`, `genohype`, and `fastVEP` checkouts in
the layout documented in the README. Do not test it with `terraform apply` or a
full-scale run without explicit maintainer approval.

## Common contribution paths

### Change a workload

Keep sequencing deterministic. Document the public origin of identifiers, the
rationale for weights, and whether the change is suitable only for harness
validation or has been reviewed as representative. Add or update focused runner
tests. Do not describe representative seeds as measured production traffic.

### Change the runner or SQLite contract

Preserve the `runs`, `percentiles`, `requests`, and `arm_footprints` contract or
document a migration. Add focused assertions to `benchmark/selftest.ts` or
`benchmark/smoke.ts`, then confirm the dashboard exporter and self-test still
pass. Changes to percentiles, error handling, cold-cache semantics, or oracle
behavior require methodology review.

### Add a backend arm

Backend implementations belong in
[`broadinstitute/gnomad-browser-lite`](https://github.com/broadinstitute/gnomad-browser-lite).
This repository should add only the benchmark configuration and orchestration
needed to exercise a public, tested API revision. Update the Terraform
`api_arms` map, `scripts/bench.sh` ordering where appropriate, documentation,
and deterministic planning tests. State whether the change adds a backend
family or only another configuration of an existing backend.

### Change the dashboard

Run the frontend typecheck, self-test, and production build. Numerical
transforms must reconcile with direct SQLite queries. Keep synthetic data
clearly labeled, preserve error and validity indicators, and do not hide omitted
or failed checks in a visual summary.

### Propose a public result snapshot

Result publication always requires explicit data and interpretation review.
Use only verified existing output; never rerun costly infrastructure solely to
fill a documentation gap. Exclude SQLite WAL/SHM files, credentials, cloud
state, private endpoints, and costly or sensitive intermediates. Include:

- harness and API revisions, immutable image digest when available, and workload;
- public fixture/data description and relevant environment;
- exact command and derivation steps;
- sample and error counts;
- cold-cache, oracle, axis-2, or axis-3 checks that were omitted or failed; and
- a clear statement that smoke-scale results are not a production recommendation.

## Pull requests

Keep commits focused and reviewable. A pull request should explain:

- the problem and intended scientific or engineering outcome;
- implemented behavior versus remaining work;
- tests run and new coverage;
- schema, workload, public-interface, methodology, or interpretation changes;
- cloud cost, permissions, and data-publication implications; and
- any AI-assisted material and how it was reviewed and tested.

Do not commit `node_modules`, `frontend/dist`, `.terraform`, Terraform state,
local `.env` files, `results/bench.sqlite`, WAL/SHM sidecars, cloud logs, or
unreviewed real benchmark output.

By contributing, you agree that your contribution will be licensed under the
repository's [MIT License](LICENSE). If an institutional contribution agreement
or additional domain review is required, maintainers will identify it during
review; do not add commit sign-off lines unless requested.
