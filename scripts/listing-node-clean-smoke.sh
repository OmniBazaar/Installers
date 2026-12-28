#!/usr/bin/env bash
# Clean-Linux smoke test for a built listing-node archive.
#
# Runs an Ubuntu 24.04 container with no system PostgreSQL and no Docker, mounts
# only the host Node binary (and libatomic when the host Node needs it), extracts
# the archive, installs through the shipped install.sh, and proves health, the
# local catalogue route, wrapper config/restart/stop, and uninstall preserving data.
#
# Usage: Installers/scripts/listing-node-clean-smoke.sh <linux-archive.tar.gz>
# Requires: rootless podman and the ubuntu:24.04 image (pull it first or use an
# existing local image). The container setup is intentionally documented here:
# Ubuntu 24.04 does not ship Node.js, so the host's Node 20+ runtime is mounted
# read-only at /usr/local/bin/node (plus libatomic if ldd reports it).
set -euo pipefail

ARCHIVE="${1:-}"
if [ -z "$ARCHIVE" ] || [ ! -f "$ARCHIVE" ]; then
  echo "usage: $0 <linux-archive.tar.gz>" >&2
  exit 2
fi
command -v podman >/dev/null 2>&1 || { echo "podman is required" >&2; exit 77; }
NODE_BIN="${OBZ_NODE_BIN:-$(command -v node || true)}"
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || { echo "Node.js 20+ is required" >&2; exit 77; }
NODE_REAL="$(command -v "$NODE_BIN")"
HERE="$(cd "$(dirname "$0")" && pwd)"
CONTAINER_SCRIPT="$HERE/listing-node-clean-smoke-container.sh"
[ -f "$CONTAINER_SCRIPT" ] || { echo "missing $CONTAINER_SCRIPT" >&2; exit 2; }

MOUNTS=(
  -v "$(realpath "$ARCHIVE"):/tmp/archive.tar.gz:ro"
  -v "$CONTAINER_SCRIPT:/tests/smoke.sh:ro"
  -v "$NODE_REAL:/usr/local/bin/node:ro"
)
LIBATOMIC="$(ldd "$NODE_REAL" 2>/dev/null | awk '/libatomic/{print $3; exit}')"
if [ -n "$LIBATOMIC" ] && [ -f "$LIBATOMIC" ]; then
  MOUNTS+=(-v "$LIBATOMIC:$LIBATOMIC:ro")
fi

podman run --rm --init --pull=never --network none "${MOUNTS[@]}" ubuntu:24.04 bash /tests/smoke.sh
