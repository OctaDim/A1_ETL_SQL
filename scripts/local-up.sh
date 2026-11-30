#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if ! command -v uv >/dev/null; then
    printf '%s\n' 'Для локального стенда требуется uv.' >&2
    exit 1
fi
cd -- "$root"
for path in .local .local/api .local/api/venv .local/cache .local/cache/uv .local/cache/tmp .local/python; do
    if [[ -L "$root/$path" ]]; then
        printf 'Каталог локального стенда должен принадлежать текущему клону: %s\n' "$path" >&2
        exit 1
    fi
done
export UV_PROJECT_ENVIRONMENT="$root/.local/api/venv"
export UV_CACHE_DIR="$root/.local/cache/uv"
export UV_PYTHON_INSTALL_DIR="$root/.local/python"
export UV_PYTHON_CACHE_DIR="$root/.local/cache/uv"
export XDG_CACHE_HOME="$root/.local/cache"
export TMPDIR="$root/.local/cache/tmp"
mkdir -p -- "$root/.local/api" "$UV_CACHE_DIR" "$UV_PYTHON_INSTALL_DIR" "$TMPDIR"
printf '%s\n' 'Готовим окружение приложения через uv.'
exec uv run --locked --no-dev --python 3.12 python -m scripts.local_stack "$@"
