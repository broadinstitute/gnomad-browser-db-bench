#!/usr/bin/env bash
#
# gnomad-bench provisioning — CLICKHOUSE arm.
# (Prepended at boot with infra/provision/common.sh — uses its helpers/vars.)
#
# Installs ClickHouse server, default config (HTTP on localhost:8123, native on
# localhost:9000), default `default` user/no-password — ingest.sh connects with
# `genohype export clickhouse … http://localhost:8123 variants` and verifies with
# `clickhouse-client`. Idempotent.

set -uo pipefail

echo "--- provisioning clickhouse ---"

apt_install apt-transport-https ca-certificates curl gnupg

# Official ClickHouse apt repo (idempotent key + source).
if [[ ! -f /usr/share/keyrings/clickhouse-keyring.gpg ]]; then
  curl -fsSL https://packages.clickhouse.com/rpm/lts/repodata/repomd.xml.key \
    | gpg --dearmor -o /usr/share/keyrings/clickhouse-keyring.gpg 2>/dev/null || true
fi
if [[ ! -f /etc/apt/sources.list.d/clickhouse.list ]]; then
  echo "deb [signed-by=/usr/share/keyrings/clickhouse-keyring.gpg] https://packages.clickhouse.com/deb stable main" \
    > /etc/apt/sources.list.d/clickhouse.list
fi

# clickhouse-server prompts for a default-user password interactively; suppress it.
export DEBIAN_FRONTEND=noninteractive
apt_install clickhouse-server clickhouse-client

# Bind HTTP/native to localhost only (defence-in-depth on top of the firewall).
# Drop-in config override → idempotent, survives package upgrades.
mkdir -p /etc/clickhouse-server/config.d
if [[ ! -f /etc/clickhouse-server/config.d/gnomad-bench-listen.xml ]]; then
  cat > /etc/clickhouse-server/config.d/gnomad-bench-listen.xml <<'EOF'
<clickhouse>
    <!-- gnomad-bench-managed: localhost-only HTTP(8123)/native(9000). -->
    <listen_host>127.0.0.1</listen_host>
    <listen_host>::1</listen_host>
</clickhouse>
EOF
fi

systemctl enable clickhouse-server
systemctl restart clickhouse-server

# Wait for the HTTP endpoint before declaring success (informational only).
for _ in $(seq 1 30); do
  curl -fs http://localhost:8123/ping >/dev/null 2>&1 && break
  sleep 2
done

# Stage the genohype binary used by `genohype export clickhouse …` on this VM.
stage_genohype

echo "=== clickhouse provision done: $(date -u +%FT%TZ) ==="
