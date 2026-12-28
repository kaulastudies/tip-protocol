#!/bin/bash
# Three checkouts with the same test network: node 2.10.0, node 2.10.1, and 2.10.1 with our four open changes.
# usage: prepare.sh <new folder>
set -euo pipefail
W=${1:?name a new folder}; mkdir "$W"; W=$(cd "$W" && pwd); R=$(git rev-parse --show-toplevel)
declare -A AT=([old]=61db3b4c [new]=29b46c0c [ours]=3d898db8)
for t in old new ours; do git -C "$R" worktree add -q --detach "$W/$t" "${AT[$t]}"; done
(cd "$W/old" && npm install --no-audit --no-fund --loglevel=error && cp .env.example .env && npm run -s seed:local > "$W/seed.log" 2>&1) || { tail -20 "$W/seed.log"; exit 1; }
for t in new ours; do
  ln -s "$W/old/node_modules" "$W/$t/node_modules"
  cp -r "$W/old/.env" "$W/old/node2-env" "$W/old/node3-env" "$W/$t/"
  cp -r "$W/old/genesis-data/." "$W/$t/genesis-data/"
done
for t in old new ours; do echo "$t: node $(node -p "require('$W/$t/node/package.json').version"), commit $(git -C "$W/$t" rev-parse --short=8 HEAD)"; done
