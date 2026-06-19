#!/usr/bin/env bash
#
# gnomad-bench provisioning — POSTGRES arm.
# (Prepended at boot with infra/provision/common.sh — uses its helpers/vars.)
#
# Installs the distro PostgreSQL, binds it to localhost, and creates the `bench`
# role + `bench` database that ingest.sh connects to as `postgres://bench@localhost/
# bench` (no password — local "trust" for the loopback so the on-VM `genohype export`
# and `psql -U bench -d bench` both connect without a secret). Idempotent.

set -uo pipefail

echo "--- provisioning postgres ---"
apt_install postgresql postgresql-client

# Resolve the installed cluster's config dir (version-agnostic; Debian 12 ships 15).
PG_CONF="$(ls -d /etc/postgresql/*/main 2>/dev/null | head -1)"
if [[ -z "${PG_CONF}" ]]; then
  echo "ERROR: no PostgreSQL cluster config dir found under /etc/postgresql"
  exit 0   # non-fatal: don't wedge the rest of boot; operator can inspect the log
fi
echo "postgres cluster config: ${PG_CONF}"

# Bind to ALL interfaces so the shared Rust API on Cloud Run can reach this VM over
# the bench VPC (the API does NOT run on the VM — it connects to 10.190.0.x:5432).
# The INTERNAL-ONLY firewall (subnet-scoped) is the actual access control.
# Idempotent: rewrite the directive in place, append if absent.
if grep -qE "^#?listen_addresses" "${PG_CONF}/postgresql.conf"; then
  sed -ri "s/^#?listen_addresses.*/listen_addresses = '*'/" "${PG_CONF}/postgresql.conf"
else
  echo "listen_addresses = '*'" >> "${PG_CONF}/postgresql.conf"
fi

# Auth: `trust` for the `bench` role (no password), matching postgres://bench@…/bench
# from both the on-VM ingest (127.0.0.1) and the Cloud Run API (VPC subnet
# 10.190.0.0/20). pg_hba is FIRST-MATCH-WINS and the Debian default ships
# `host all all 127.0.0.1/32 scram-sha-256` ahead of anything we append — so the trust
# block MUST go at the TOP to win. Marker-guarded → idempotent.
HBA="${PG_CONF}/pg_hba.conf"
if ! grep -q "gnomad-bench-bench-trust" "${HBA}"; then
  sed -i '1i # gnomad-bench-bench-trust — passwordless `bench` role from loopback + bench VPC subnet (top-priority).\nhost all bench 127.0.0.1/32 trust\nhost all bench ::1/128 trust\nhost all bench 10.190.0.0/20 trust' "${HBA}"
fi

systemctl enable postgresql
systemctl restart postgresql

# Wait for the socket to come up before issuing DDL (fresh install can lag).
for _ in $(seq 1 30); do
  su - postgres -c "psql -tAc 'SELECT 1'" >/dev/null 2>&1 && break
  sleep 1
done

# Create the bench role + bench database idempotently (SUPERUSER keeps the on-VM
# ingest's --recreate / table creation unconstrained; it's a single-tenant bench VM).
su - postgres -c "psql -tAc \"SELECT 1 FROM pg_roles WHERE rolname='bench'\" | grep -q 1" \
  || su - postgres -c "psql -c \"CREATE ROLE bench LOGIN SUPERUSER\""
su - postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='bench'\" | grep -q 1" \
  || su - postgres -c "createdb -O bench bench"

# Stage the genohype binary used by `genohype export postgres …` on this VM.
stage_genohype

echo "=== postgres provision done: $(date -u +%FT%TZ) ==="
