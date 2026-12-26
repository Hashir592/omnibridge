# Tool images used by the gate and the dev scripts, pinned by digest (ADR-019, ADR-031, PS-007).
# Sourced by scripts/*.sh.
# shellcheck shell=bash
GITLEAKS_IMAGE='ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f'
OSV_SCANNER_IMAGE='ghcr.io/google/osv-scanner:v2.7.0@sha256:4f3b7e2c64b9d38a5febc5a7e4a3dfef1d1362f726dea7a2ef4762b46469fcd0'
ACTIONLINT_IMAGE='rhysd/actionlint:1.7.12@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667'
CADDY_IMAGE='caddy:2.11.7-alpine@sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f'
SOPS_IMAGE='ghcr.io/getsops/sops:v3.13.3-alpine@sha256:ae501277bf742f1662e0f881f43dd8fd6798b489a8058e921dbf6cda597140ea'
# Local dev tool only: refreshes the Linux UI reference screenshots (ADR-039, scripts/ui-refs.sh).
PLAYWRIGHT_IMAGE='mcr.microsoft.com/playwright:v1.64.1-noble@sha256:7852dc5a7d72f5fe458a597d690f6c42fbc8e9e26ddfa95f8e6ef552558d9bbf'
# Load test only, never part of the product (ADR-018, AGPL; scripts/load-test.sh).
K6_IMAGE='grafana/k6:2.3.0@sha256:2dd4756ec6e14e62778916e1eb850108e4b499304c02df56760fa0bdb0fba0b8'

# The repo path as Docker on this host wants it for a bind mount (Git Bash on Windows needs the
# Windows form).
docker_src() {
  (cd "$1" && (pwd -W 2>/dev/null || pwd))
}

# docker run with MSYS path rewriting off, so container paths such as /repo reach Docker intact.
# Scoped to docker only: turning it off globally breaks the corepack shim on Windows.
docker_run() {
  MSYS_NO_PATHCONV=1 docker run "$@"
}
