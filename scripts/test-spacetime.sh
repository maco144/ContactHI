#!/usr/bin/env bash
# test-spacetime.sh — module + router against a throwaway local SpacetimeDB.
#
# Checks that the module validates its caller, that private tables stay private,
# and that signed send → status works for an authorized router.
#
# Usage: STDB_BIN=/path/to/spacetimedb-standalone scripts/test-spacetime.sh
#   Engine 2.0.4: the spacetime-*.tar.gz asset of the SpacetimeDB v2.0.4 release.
#   Needs cargo (wasm32-unknown-unknown), node, curl, jq, openssl 3. Touches no real database.

set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/sign.sh

STDB_BIN="${STDB_BIN:?path to the spacetimedb-standalone 2.0.4 binary}"
STDB_PORT="${STDB_PORT:-3973}" CHI_PORT="${CHI_PORT:-3974}"
STDB="http://127.0.0.1:$STDB_PORT" CHI="http://127.0.0.1:$CHI_PORT"
DB="$STDB/v1/database/contacthi"
TMP=$(mktemp -d) PIDS=() FAILS=0
trap 'kill "${PIDS[@]}" 2>/dev/null || true; wait 2>/dev/null || true; rm -rf "$TMP"' EXIT

check() { # name, expected, actual
  if [ "$2" = "$3" ]; then echo "  OK    $1"
  else echo "  FAIL  $1 — expected '$2', got '$3'"; FAILS=$((FAILS+1)); fi
}
wait_for() { for _ in $(seq 50); do curl -s -o /dev/null "$1" && return; sleep 0.2; done; echo "no answer: $1" >&2; exit 1; }
post() { # token, path, body → body in $TMP/out, prints HTTP code
  local auth=(); [ -n "$1" ] && auth=(-H "authorization: Bearer $1")
  curl -s -o "$TMP/out" -w '%{http_code}' -X POST "$DB/$2" "${auth[@]}" -H 'content-type: application/json' --data-raw "$3"
}

cargo build -q --locked --release --target wasm32-unknown-unknown --manifest-path router/spacetimedb-module/Cargo.toml
WASM="${CARGO_TARGET_DIR:-router/spacetimedb-module/target}/wasm32-unknown-unknown/release/contacthi_spacetimedb.wasm"
[ -d router/router-node/node_modules ] || npm ci --prefix router/router-node
npm run -s build --prefix router/router-node

"$STDB_BIN" start --listen-addr "127.0.0.1:$STDB_PORT" --data-dir "$TMP/data" --non-interactive \
  --jwt-pub-key-path "$TMP/pub" --jwt-priv-key-path "$TMP/priv" >"$TMP/engine.log" 2>&1 & PIDS+=($!)
wait_for "$STDB/v1/ping"
for who in owner router other; do curl -s -X POST "$STDB/v1/identity" >"$TMP/$who.json"; done
token() { jq -r .token "$TMP/$1.json"; }
OWNER=$(token owner) ROUTER=$(token router) OTHER=$(token other)
ROUTER_ID="0x$(jq -r .identity "$TMP/router.json")"
curl -sf -o /dev/null -X PUT "$DB" -H "authorization: Bearer $OWNER" --data-binary @"$WASM"

CALLS=( # every reducer, with well-formed arguments
  'submit_message ["x","did:a","AA","did:b","inform.x",1,300,"text/plain",1,99999999999999,"n",""]'
  'update_ack ["x","read",{"none":[]},{"none":[]}]'
  'cache_preferences ["did:b","[]","block",300]'
  'register_node ["n","http://x"]'
  'write_agent_inbox ["x","did:b","did:a","AA","inform.x","text/plain","1",1]'
  'mark_inbox_read ["x"]'
  'expire_messages []'
)
COUNT='["did:chi:a","did:chi:b",0]'
ADD="INSERT INTO authorized_routers (identity, label) VALUES ($ROUTER_ID, 'test')"

echo "== unauthorized callers"
check "every reducer is covered here" "$(grep -c '^#\[spacetimedb::reducer' router/spacetimedb-module/src/lib.rs)" "${#CALLS[@]}"
for call in "${CALLS[@]}"; do
  check "${call%% *} refused, no token"    530 "$(post '' "call/${call%% *}" "${call#* }")"
  check "${call%% *} refused, other token" 530 "$(post "$OTHER" "call/${call%% *}" "${call#* }")"
done
post "$OTHER" call/count_messages_since "$COUNT" >/dev/null
check "count_messages_since refused" 1 "$(jq '.[0]' "$TMP/out")"
for who in "$OTHER" "$ROUTER"; do check "only the owner can authorize" 400 "$(post "$who" sql "$ADD")"; done

echo "== authorized router: send, status"
check "owner authorizes the router" 200 "$(post "$OWNER" sql "$ADD")"
export SPACETIMEDB_URL="$STDB" SPACETIMEDB_DB=contacthi SPACETIMEDB_TOKEN="$ROUTER"
env PORT="$CHI_PORT" CHI_ALLOW_NO_REGISTRY=true REGISTRY_CONTRACT= NULLCONE_URL=http://127.0.0.1:9 \
  node router/router-node/dist/index.js >"$TMP/router.log" 2>&1 & PIDS+=($!)
wait_for "$CHI/v1/health"
new_key "$TMP/sender.pem"
SENDER=$(key_did "$TMP/sender.pem")
send() { # message_id, jq filter applied after signing, age in ms → HTTP code
  local envelope
  envelope=$(jq -nc --arg id "$1" --arg did "$SENDER" --argjson now "$(($(date +%s%3N) - ${3:-0}))" '{version: "1.0",
    message_id: $id, sender_did: $did, sender_type: "AA", recipient_did: "did:chi:b", intent: "inform.test",
    payload: "hi", payload_type: "text/plain", created_at: $now, ttl_seconds: 300}')
  curl -s -o "$TMP/sent" -w '%{http_code}' -X POST "$CHI/v1/send" -H 'content-type: application/json' \
    -d "$(sign_envelope "$TMP/sender.pem" "$envelope" | jq -c "${2:-.}")"
}
check "send, no signature" 400 "$(send t0 'del(.signature)')"
check "send, altered"      400 "$(send t0 '.payload = "ho"')"
check "send" 202 "$(send t1)"
check "status" "delivered agent-inbox" "$(curl -s "$CHI/v1/status/t1" | jq -r '"\(.status) \(.channel_used)"')"
check "rate-limit count" 1 "$(node -e '
  require("./router/router-node/dist/services/spacetime.js")
    .countMessagesInWindow(process.argv[1], "did:chi:b", 86400).then(console.log)' "$SENDER")"

echo "== repeated and backdated messages"
ack() { curl -s "$CHI/v1/status/$1"; }
count_since() { post "$ROUTER" call/count_messages_since "[\"$SENDER\",\"did:chi:b\",$1]" >/dev/null; jq -c . "$TMP/out"; }
FIRST=$(ack t1) SINCE=$(date +%s%3N)
check "repeated ID refused" "409 DUPLICATE_MESSAGE" "$(send t1) $(jq -r .error "$TMP/sent")"
check "first status unchanged" "$FIRST" "$(ack t1)"
check "ten at once, one accepted" "1 202 9 409" "$(for _ in $(seq 10); do echo "$(send t3)" & done | sort | uniq -c | xargs)"
check "backdated, accepted" 202 "$(send t4 . 240000)"
check "both counted by arrival" "[0,2]" "$(count_since "$SINCE")"
check "expired is an error" 530 "$(post "$ROUTER" call/submit_message '["t5","did:a","AA","did:b","inform.x",1,1,"text/plain",1,2,"n",""]')"

echo "== table access"
for t in messages message_threads agent_inbox preference_cache authorized_routers; do
  check "$t private" 400 "$(post "$OTHER" sql "SELECT * FROM $t")"
done
for t in acks router_nodes; do check "$t public" 200 "$(post "$OTHER" sql "SELECT * FROM $t")"; done

echo "== removed router"
check "owner removes the router" 200 "$(post "$OWNER" sql "DELETE FROM authorized_routers WHERE identity = $ROUTER_ID")"
check "send refused" 503 "$(send t2)"

echo
if [ "$FAILS" -gt 0 ]; then echo "$FAILS failed"; exit 1; fi
echo "all passed"
