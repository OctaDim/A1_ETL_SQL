#!/usr/bin/env bash
set -euo pipefail
umask 077

version=24.22.3
install=${1:?Укажите каталог Node.js внутри проекта}
if command -v node >/dev/null && command -v npm >/dev/null &&
    node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); process.exit(major === 24 && (minor > 22 || (minor === 22 && patch >= 3)) ? 0 : 1)'; then
    node_bin=$(dirname -- "$(command -v node)")
    if [[ -x "$node_bin/npm" ]]; then
        printf '%s\n' "$node_bin"
        exit 0
    fi
fi

case "$(uname -m)" in
    x86_64) arch=x64; sha=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb ;;
    aarch64) arch=arm64; sha=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c ;;
    *) printf '%s\n' 'Архитектура для локальной установки Node.js не поддерживается.' >&2; exit 1 ;;
esac
if [[ "$(uname -s)" != Linux ]]; then
    printf '%s\n' 'Локальный загрузчик Node.js рассчитан на Linux.' >&2
    exit 1
fi

mkdir -p -- "$install"
install=$(cd -- "$install" && pwd)
bundle="node-v$version-linux-$arch"
target="$install/$bundle"
if [[ ! -x "$target/bin/node" || ! -x "$target/bin/npm" ]]; then
    scratch=$(mktemp -d "$install/.download.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    printf 'Загружаем Node.js %s в каталог проекта.\n' "$version" >&2
    curl --fail --silent --show-error --location --retry 2 --max-time 180 --proto '=https' \
        "https://nodejs.org/dist/v$version/$bundle.tar.xz" -o "$scratch/archive.tar.xz"
    printf '%s  %s\n' "$sha" "$scratch/archive.tar.xz" | sha256sum --check --status
    tar --extract --xz --file "$scratch/archive.tar.xz" --directory "$scratch" \
        --no-same-owner --no-same-permissions
    mv -T -- "$scratch/$bundle" "$target" ||
        [[ -x "$target/bin/node" && -x "$target/bin/npm" ]]
fi
[[ "$("$target/bin/node" --version)" == "v$version" ]]
printf '%s\n' "$target/bin"
