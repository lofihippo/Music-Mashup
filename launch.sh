#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
PYTHONPATH="$PROJECT_DIR/..${PYTHONPATH:+:$PYTHONPATH}" exec "$PROJECT_DIR/.venv/bin/python" -m musicmashup "$@"
