# GitHub repository settings review

This is an administrator checklist, not an automated settings change. It records
the public state audited on 2026-07-21 and the settings recommended after this
branch is reviewed and merged. Do not apply protection rules until the named CI
checks have completed successfully on GitHub.

## Audited public state

- Repository: `broadinstitute/gnomad-browser-db-bench`, public, default branch
  `main` at `90dc8f9e81a0550235c7361599d87651b48a3049`.
- Description: “Benchmark harness comparing database backends for a gnomAD-style
  variant browser API”; no homepage and no topics.
- GitHub did not detect a license, and the repository had no contribution guide,
  issue template, pull-request template, or project CI workflow.
- The Broad organization-level
  [Code of Conduct](https://github.com/broadinstitute/.github/blob/main/CODE_OF_CONDUCT.md)
  resolved publicly while logged out.
- `main` had no branch protection or repository ruleset. The only workflow was
  Dependabot Updates; two Dependabot pull requests had no status checks.
- Issues, Projects, and Wiki were enabled; Discussions and Pages were disabled.
- Actions were enabled for all actions. The repository default workflow token
  permission was **write**, and workflows could approve pull-request reviews.
- Dependabot security updates, secret scanning, push protection, and vulnerability
  alerts were enabled. Private vulnerability reporting was disabled.
- There were no tags or releases. The public contributor list contained one
  contributor; no community activity should be inferred or manufactured.

## Recommended metadata

**Description**

> Reproducible benchmark harness for gnomAD-style variant-browser datastore backends

**Topics**

```text
genomics
bioinformatics
gnomad
benchmarking
database-benchmark
typescript
sqlite
terraform
cloud-run
data-visualization
```

Leave the homepage blank until a durable public dashboard or documentation site
exists. A repository link presented as a deployed benchmark would be misleading.
Do not create a release solely for appearance; a reviewed, tagged result snapshot
is more meaningful for this repository.

## Recommended Actions settings

- Change the default `GITHUB_TOKEN` permission from **read/write** to
  **read repository contents**.
- Disable “Allow GitHub Actions to create and approve pull requests” unless a
  reviewed automation use case requires it.
- Keep secret scanning, push protection, Dependabot security updates, and
  vulnerability alerts enabled.
- Consider restricting allowed actions or requiring immutable action SHAs as an
  organization-wide policy; do not impose a repository-only rule that conflicts
  with Broad policy.

The committed workflow declares `contents: read`, makes no cloud calls, and has
four stable, separately protectable job names:

```text
Runner
Deterministic smoke benchmark
Dashboard
Infrastructure
```

## Recommended `main` protection

After all four checks have run successfully on GitHub:

1. Require pull requests before merging.
2. Require the four checks listed above and require branches to be up to date.
3. Require review conversations to be resolved.
4. Block force pushes and branch deletion.
5. Apply the rules to administrators unless an explicitly documented emergency
   process requires bypass.
6. Require one approving review only after a second active maintainer/reviewer is
   designated. Do not manufacture a nominal reviewer or block the sole current
   maintainer without an agreed fallback.

Keep the check names stable once protected. Renaming a workflow job without
updating the ruleset can make every pull request unmergeable.

## Recommended repository features and merge behavior

- Keep Issues enabled.
- Disable Wiki because versioned methodology lives under `docs/`.
- Disable Projects unless the team creates and maintains an actual public board.
- Leave Discussions disabled until maintainers can support it.
- Enable automatic deletion of merged head branches.
- Prefer squash merge for routine pull requests; retain author attribution and
  reviewed co-authorship. Do not generate artificial issues, pull requests, or
  reviews to create activity signals.

## Administrator validation after applying settings

- Open a test pull request from a real maintenance change, not an empty activity
  artifact.
- Confirm all four required checks appear under exactly the names above.
- Confirm a failing check blocks merge and force-push/deletion controls apply.
- Confirm the MIT license, contribution guide, templates, topics, and public Code
  of Conduct link render while logged out.
- Review the two existing Dependabot pull requests only after CI runs against
  their actual dependency changes.
