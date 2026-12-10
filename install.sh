#!/usr/bin/env sh
set -eu

# One-command installer for agy-turbo (macOS / Linux)
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 20 is required. https://nodejs.org/" >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (found $(node -v))." >&2
  exit 1
fi

SCRIPT_DIR=""
case "$0" in
  */*|*.sh)
    if [ -f "$0" ]; then
      SCRIPT_DIR="$(CDPATH= cd -P "$(dirname "$0")" 2>/dev/null && pwd -P)" || SCRIPT_DIR=""
    fi
    ;;
esac

if [ -n "$SCRIPT_DIR" ] && [ -f "${SCRIPT_DIR}/scripts/install.mjs" ]; then
  exec node "${SCRIPT_DIR}/scripts/install.mjs" "${1:-install}" "$@"
fi

REPO_URL="${AGY_TURBO_REPO:-https://github.com/YSJ862886/agy-turbo.git}"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agy-turbo-install.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT INT TERM
git clone --depth 1 -- "${REPO_URL}" "${TMP_DIR}"
node "${TMP_DIR}/scripts/install.mjs" "${1:-install}" "$@"
