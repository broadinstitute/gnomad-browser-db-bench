#!/usr/bin/env bash
# Clean-checkout software checks mirrored by GitHub Actions. No cloud calls.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

node - <<'NODE'
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  throw new Error(`Node >=22.5.0 is required; found ${process.version}`);
}
NODE

printf '\n== runner dependencies and checks ==\n'
npm --prefix benchmark ci
npm --prefix benchmark run typecheck
npm --prefix benchmark run selftest
npm --prefix benchmark run smoke

printf '\n== dashboard dependencies and checks ==\n'
npm --prefix frontend ci
npm --prefix frontend run typecheck
npm --prefix frontend run selftest
npm --prefix frontend run build

printf '\n== shell syntax ==\n'
for script in scripts/*.sh infra/provision/*.sh; do
  bash -n "$script"
done

printf '\nAll local software checks passed. No cloud resources were accessed.\n'
