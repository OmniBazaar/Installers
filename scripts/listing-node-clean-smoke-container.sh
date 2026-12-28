#!/bin/bash
set -euo pipefail
# Inside the clean Ubuntu 24.04 container.
command -v psql >/dev/null 2>&1 && { echo "container unexpectedly has psql"; exit 1; } || true
command -v postgres >/dev/null 2>&1 && { echo "container unexpectedly has postgres"; exit 1; } || true
command -v docker >/dev/null 2>&1 && { echo "container unexpectedly has docker"; exit 1; } || true

useradd -m -s /bin/bash nodeuser
mkdir -p /home/nodeuser/extract
tar xzf /tmp/archive.tar.gz -C /home/nodeuser/extract
chown -R nodeuser:nodeuser /home/nodeuser/extract

su -s /bin/bash nodeuser -c '
  set -euo pipefail
  export HOME=/home/nodeuser
  export PATH=/usr/local/bin:$HOME/custom-bin:$PATH
  export OBZ_NODE=/usr/local/bin/node
  export OBZ_BIN_DIR=/home/nodeuser/custom-bin
  export OBZ_ROOT="$HOME/extract/listing-node/"
  export AVALANCHE_RPC_URL=http://127.0.0.1:1
  export GATEWAY_URL=http://127.0.0.1:1
  cd "$HOME/extract/listing-node"
  timeout 180 sh ./install.sh > "$HOME/install.out" 2>&1 || { cat "$HOME/install.out"; exit 1; }
  ROOT="$HOME/extract/listing-node"
  test -f "$ROOT/config/listing-node.env"
  test -f "$ROOT/config/postgres-admin.pw"
  test "$(stat -c %a "$ROOT")" = "700"
  test "$(stat -c %a "$ROOT/config")" = "700"
  test "$(stat -c %a "$ROOT/data")" = "700"
  test "$(stat -c %a "$ROOT/logs")" = "700"
  test "$(stat -c %a "$ROOT/config/listing-node.env")" = "600"
  test "$(stat -c %a "$ROOT/config/postgres-admin.pw")" = "600"
  grep -qx "OBZ_WRAPPER_PATH=$HOME/custom-bin/obz-listing-node" "$ROOT/config/listing-node.env"
  ! grep -q "^PGPASSWORD=" "$ROOT/config/listing-node.env"
  ADMIN_PW="$(cat "$ROOT/config/postgres-admin.pw")"
  ! grep -qF "$ADMIN_PW" "$ROOT/config/listing-node.env"
  PORT="$(sed -n "s/^NODE_PORT=//p" "$ROOT/config/listing-node.env" | head -1)"
  [ -n "$PORT" ]
  /usr/local/bin/node -e "
    (async () => {
      const h = await (await fetch(\"http://127.0.0.1:${PORT}/health\")).json();
      if (h.component !== \"omnibazaar-listing-node\" || h.status !== \"ok\") throw new Error(\"health: \" + JSON.stringify(h));
      const c = await fetch(\"http://127.0.0.1:${PORT}/api/v1/marketplace/listings\");
      if (c.status !== 200) throw new Error(\"catalogue status \" + c.status);
      const body = await c.json();
      if (body.scope !== \"own\" || !Array.isArray(body.listings)) throw new Error(\"catalogue body \" + JSON.stringify(body));
    })().catch((e) => { console.error(e); process.exit(1); });
  "
  obz-listing-node status >/dev/null
  obz-listing-node config >/dev/null
  obz-listing-node restart >/dev/null
  /usr/local/bin/node -e "
    fetch(\"http://127.0.0.1:${PORT}/health\").then(async (r) => {
      const h = await r.json();
      if (r.status !== 200 || h.component !== \"omnibazaar-listing-node\" || h.status !== \"ok\") throw new Error(JSON.stringify(h));
    }).catch((e) => { console.error(e); process.exit(1); });
  "
  obz-listing-node stop >/dev/null
  ! /usr/local/bin/node -e "fetch(\"http://127.0.0.1:${PORT}/health\").then(() => process.exit(0)).catch(() => process.exit(1))" 2>/dev/null
  unset OBZ_BIN_DIR
  obz-listing-node uninstall >/dev/null
  test ! -e "$HOME/custom-bin/obz-listing-node"
  test -f "$ROOT/config/listing-node.env"
  test -f "$ROOT/config/postgres-admin.pw"
  test -d "$ROOT/data"
  test ! -d "$ROOT/app"
  test ! -d "$ROOT/pgsql"
  echo "CLEAN_SMOKE_OK"
'
