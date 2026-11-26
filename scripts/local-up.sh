#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if ! command -v uv >/dev/null; then
    printf '%s\n' 'Для локального стенда требуется uv.' >&2
    exit 1
fi
cd -- "$root"
if [[ -L "$root/.local" || -L "$root/.local/api" || -L "$root/.local/api/venv" ]]; then
    printf '%s\n' 'Каталоги локального стенда должны принадлежать текущему клону.' >&2
    exit 1
fi
export UV_PROJECT_ENVIRONMENT="$root/.local/api/venv"
mkdir -p -- "$root/.local/api"
printf '%s\n' 'Готовим окружение приложения через uv.'
exec uv run --locked --no-dev --python 3.12 python -m scripts.local_stack "$@"
