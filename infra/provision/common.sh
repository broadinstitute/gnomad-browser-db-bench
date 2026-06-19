#!/usr/bin/env bash
#
# gnomad-bench provisioning — COMMON header.
#
# Prepended (by Terraform's `join`) to every per-arm startup script so each DB VM
# shares the same logging, idempotency helpers, and genohype-binary staging. This
# file is NOT a standalone script; it has no `set -e` exit-on-error so a missing
# optional step (e.g. the genohype binary not yet uploaded) never fails first boot.
#
# Runs as root via GCE `metadata_startup_script` on every boot. Everything here is
# idempotent: re-running it must be a no-op once the VM is provisioned.

# Log to a predictable file AND the serial console so `gcloud ... get-serial-port`
# and the startup-script status are both useful when debugging a boot.
exec > >(tee -a /var/log/gnomad-bench-provision.log) 2>&1
echo "=== gnomad-bench provision start: $(date -u +%FT%TZ) (arm=${ARM:-?}) ==="

# Export bucket holding the operator-uploaded genohype Linux binary (see below).
# Kept in sync with infra/variables.tf var.export_bucket via Terraform templating;
# falls back to the default name if the placeholder was not substituted.
EXPORT_BUCKET="${EXPORT_BUCKET:-gnomad-bench-export}"
GENOHYPE_GCS="gs://${EXPORT_BUCKET}/bin/genohype"
GENOHYPE_BIN="/usr/local/bin/genohype"

# stage_genohype — pull the prebuilt linux/amd64 genohype binary from the export
# bucket to /usr/local/bin/genohype and make it executable. Only the postgres / es /
# clickhouse arms run `genohype export …` ON the VM, so only their scripts call this.
#
# IDEMPOTENT + NON-FATAL: if the object isn't uploaded yet (first boot before the
# operator stages it) we log a warning and continue — the operator can re-run the
# startup script or simply `gsutil cp` the binary later (see docs/phase4-ingest.md).
# We refresh on every boot so a newer binary upload is picked up after a VM reset.
stage_genohype() {
  echo "--- staging genohype binary from ${GENOHYPE_GCS} ---"
  if gsutil -q stat "${GENOHYPE_GCS}" 2>/dev/null; then
    if gsutil cp "${GENOHYPE_GCS}" "${GENOHYPE_BIN}.tmp" 2>/dev/null; then
      chmod +x "${GENOHYPE_BIN}.tmp"
      mv -f "${GENOHYPE_BIN}.tmp" "${GENOHYPE_BIN}"
      echo "genohype staged: $("${GENOHYPE_BIN}" --version 2>/dev/null || echo 'version unavailable')"
    else
      echo "WARN: genohype object exists but copy failed; leaving any existing ${GENOHYPE_BIN} in place"
      rm -f "${GENOHYPE_BIN}.tmp"
    fi
  else
    echo "WARN: ${GENOHYPE_GCS} not found yet — upload it with:"
    echo "      gsutil cp ./genohype ${GENOHYPE_GCS}"
    echo "      then re-run the startup script or 'gsutil cp ${GENOHYPE_GCS} ${GENOHYPE_BIN} && chmod +x ${GENOHYPE_BIN}'"
  fi
}

# apt_install <pkg...> — install packages only if not already present (idempotent).
apt_install() {
  local missing=()
  local p
  for p in "$@"; do
    dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y
    apt-get install -y "${missing[@]}"
  fi
}
