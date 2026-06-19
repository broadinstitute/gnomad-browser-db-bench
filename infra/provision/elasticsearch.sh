#!/usr/bin/env bash
#
# gnomad-bench provisioning — ELASTICSEARCH arm.
# (Prepended at boot with infra/provision/common.sh — uses its helpers/vars.)
#
# Installs a single-node Elasticsearch 8.x with security DISABLED, bound to
# localhost:9200 (ingest.sh talks plain http://localhost:9200). Idempotent.

set -uo pipefail

echo "--- provisioning elasticsearch ---"

# Elastic isn't in Debian's repos — add the official 8.x apt source (idempotent).
apt_install apt-transport-https ca-certificates curl gnupg

if [[ ! -f /usr/share/keyrings/elasticsearch-keyring.gpg ]]; then
  curl -fsSL https://artifacts.elastic.co/GPG-KEY-elasticsearch \
    | gpg --dearmor -o /usr/share/keyrings/elasticsearch-keyring.gpg
fi
if [[ ! -f /etc/apt/sources.list.d/elastic-8.x.list ]]; then
  echo "deb [signed-by=/usr/share/keyrings/elasticsearch-keyring.gpg] https://artifacts.elastic.co/packages/8.x/apt stable main" \
    > /etc/apt/sources.list.d/elastic-8.x.list
fi

apt_install elasticsearch

# Single-node, security off, bound to localhost. Marker-guarded → idempotent: we
# replace the whole config with our managed block only once.
ES_YML="/etc/elasticsearch/elasticsearch.yml"
if ! grep -q "gnomad-bench-managed" "${ES_YML}" 2>/dev/null; then
  cat > "${ES_YML}" <<'EOF'
# gnomad-bench-managed — single-node, security-disabled, VPC-reachable.
cluster.name: gnomad-bench
node.name: gnomad-bench-es
# Keep the deb package's data/log dirs (created with elasticsearch:elasticsearch
# ownership). Omitting these makes ES fall back to $ES_HOME/{data,logs}, which the
# service user can't create → "Unable to create logs dir" (exit 78) on startup.
path.data: /var/lib/elasticsearch
path.logs: /var/log/elasticsearch
# Bind to all interfaces so the shared Rust API on Cloud Run can reach this VM over
# the bench VPC (the API connects to 10.190.0.x:9200; it does NOT run on the VM).
# `discovery.type: single-node` bypasses ES production bootstrap checks, so binding
# off-loopback is safe; the INTERNAL-ONLY firewall is the actual access control.
network.host: 0.0.0.0
http.port: 9200
discovery.type: single-node
xpack.security.enabled: false
xpack.security.enrollment.enabled: false
EOF
fi

# Cap the JVM heap so ES fits the smoke e2-standard-4 (4 vCPU / 16 GiB). Half the
# RAM is the ES rule of thumb; pick a conservative value that also fits subset/full.
# Marker-guarded JVM options drop-in → idempotent.
mkdir -p /etc/elasticsearch/jvm.options.d
if [[ ! -f /etc/elasticsearch/jvm.options.d/gnomad-bench-heap.options ]]; then
  # ~50% of total RAM, capped at 8g (subset/full have more, but >8g hurts ES GC).
  TOTAL_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
  HEAP_MB=$(( TOTAL_MB / 2 ))
  (( HEAP_MB > 8192 )) && HEAP_MB=8192
  (( HEAP_MB < 1024 )) && HEAP_MB=1024
  cat > /etc/elasticsearch/jvm.options.d/gnomad-bench-heap.options <<EOF
-Xms${HEAP_MB}m
-Xmx${HEAP_MB}m
EOF
fi

# The deb install auto-configures security and seeds the keystore with transport/
# http SSL secure_passwords. With security disabled (above) but ssl.enabled unset,
# ES refuses to boot ("[…ssl.enabled] is not set, but …secure_password configured").
# Drop those stale SSL secure-settings so a security-disabled node boots cleanly.
KS=/usr/share/elasticsearch/bin/elasticsearch-keystore
for k in $(ES_PATH_CONF=/etc/elasticsearch "${KS}" list 2>/dev/null | grep -E "xpack\.security\..*ssl\..*secure_password"); do
  ES_PATH_CONF=/etc/elasticsearch "${KS}" remove "${k}" || true
done

systemctl daemon-reload
systemctl enable elasticsearch
systemctl restart elasticsearch

# Wait for the node to answer before declaring success (informational only).
for _ in $(seq 1 60); do
  curl -fs http://localhost:9200 >/dev/null 2>&1 && break
  sleep 2
done

# Stage the genohype binary used by `genohype export elasticsearch …` on this VM.
stage_genohype

echo "=== elasticsearch provision done: $(date -u +%FT%TZ) ==="
