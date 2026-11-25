#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if ! command -v uv >/dev/null; then
    printf '%s\n' 'Oracle: требуется uv для запуска SQL-инициализатора.' >&2
    exit 1
fi
cd -- "$root"
exec uv run --locked --no-dev python -m oracle.launcher "$@"
