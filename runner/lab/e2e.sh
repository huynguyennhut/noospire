#!/usr/bin/env bash
# Local lab end-to-end: lab targets + egress init + runner against a FAKE control plane.
# Usage (repo root): runner/lab/e2e.sh [core|full]
set -euo pipefail
cd "$(dirname "$0")"
FLAVOR="${1:-core}"
if [ "$FLAVOR" = full ]; then export RUNNER_IMAGE=noospire-runner:0.1.0 LAB_JOBS_FILE=jobs.full.json
else export RUNNER_IMAGE=noospire-runner:0.1.0-core LAB_JOBS_FILE=jobs.json; fi
mkdir -p out && rm -f out/results.json out/egress_probe.json && chmod 0777 out
C="docker compose -f docker-compose.lab.yml --profile e2e"
trap '$C down -v --remove-orphans >/dev/null 2>&1 || true' EXIT
$C up -d --build weak-nginx juice-shop lab-egress
$C run --rm lab-runner
cat out/results.json | python3 -c 'import json,sys; d=json.load(sys.stdin); print({k:(v["status"],v["summary"].get("error"),len(v["findings"])) for k,v in d["completed"].items()})'
cat out/egress_probe.json
