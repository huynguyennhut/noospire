#!/usr/bin/env bash
# EduRange — training target launcher. Binds to localhost only, on purpose.
set -euo pipefail
cd "$(dirname "$0")"

HOST="${EDURANGE_HOST:-127.0.0.1}"
PORT="${EDURANGE_PORT:-8000}"

# Prefer a local venv, then the repo venv, then whatever python is on PATH.
if [ -x ".venv/bin/python" ]; then
  PY=".venv/bin/python"
elif [ -x "../../.venv/bin/python" ]; then
  PY="../../.venv/bin/python"
else
  PY="python3"
fi

echo "EduRange (TRAINING TARGET) → http://${HOST}:${PORT}"
exec "$PY" -m uvicorn app.main:app --host "$HOST" --port "$PORT" "$@"
