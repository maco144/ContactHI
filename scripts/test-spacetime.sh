#!/usr/bin/env bash
# test-spacetime.sh — module + router against a throwaway local SpacetimeDB.
#
# Checks that the module validates its caller, that private tables stay private,
# and that signed send → status → inbox works for an authorized router.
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
  'expire_messages []'
)
PROCEDURES=( # every procedure; a refusal is HTTP 200 with [1, reason]
  'count_messages_since ["did:chi:a","did:chi:b",0]'
  'use_request ["x"]'
  'list_inbox ["did:b",false,""]'
  'mark_inbox_read ["did:b","x"]'
)
ADD="INSERT INTO authorized_routers (identity, label) VALUES ($ROUTER_ID, 'test')"

echo "== unauthorized callers"
check "every reducer is covered here" "$(grep -c '^#\[spacetimedb::reducer' router/spacetimedb-module/src/lib.rs)" "${#CALLS[@]}"
for call in "${CALLS[@]}"; do
  check "${call%% *} refused, no token"    530 "$(post '' "call/${call%% *}" "${call#* }")"
  check "${call%% *} refused, other token" 530 "$(post "$OTHER" "call/${call%% *}" "${call#* }")"
done
check "every procedure is covered here" "$(grep -c '^#\[spacetimedb::procedure' router/spacetimedb-module/src/lib.rs)" "${#PROCEDURES[@]}"
for call in "${PROCEDURES[@]}"; do for who in '' "$OTHER"; do
  post "$who" "call/${call%% *}" "${call#* }" >/dev/null
  check "${call%% *} refused, $([ -n "$who" ] && echo other || echo no) token" 1 "$(jq '.[0]' "$TMP/out")"
done; done
for who in "$OTHER" "$ROUTER"; do check "only the owner can authorize" 400 "$(post "$who" sql "$ADD")"; done

echo "== authorized router: send, status"
check "owner authorizes the router" 200 "$(post "$OWNER" sql "$ADD")"
export SPACETIMEDB_URL="$STDB" SPACETIMEDB_DB=contacthi SPACETIMEDB_TOKEN="$ROUTER"
env PORT="$CHI_PORT" NODE_ENDPOINT_URL="$CHI" CHI_ALLOW_NO_REGISTRY=true REGISTRY_CONTRACT= NULLCONE_URL=http://127.0.0.1:9 \
  node router/router-node/dist/index.js >"$TMP/router.log" 2>&1 & PIDS+=($!)
wait_for "$CHI/v1/health"
new_key "$TMP/sender.pem"
SENDER=$(key_did "$TMP/sender.pem")
send() { # message_id, jq filter applied after signing, recipient, age in ms → HTTP code
  local envelope
  envelope=$(jq -nc --arg id "$1" --arg did "$SENDER" --arg to "${3:-did:chi:b}" --argjson now "$(($(date +%s%3N) - ${4:-0}))" '{version: "1.0",
    message_id: $id, sender_did: $did, sender_type: "AA", recipient_did: $to, intent: "inform.test",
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

echo "== inbox"
new_key "$TMP/reader.pem"
READER=$(key_did "$TMP/reader.pem")
inbox() { # list|read, key file, recipient_did, extra fields, created_at → HTTP code, body in $TMP/out
  sign_envelope "$2" "$(jq -nc --arg a "inbox.$1" --arg router "$CHI" --arg did "$3" --argjson at "${5:-$(date +%s%3N)}" --argjson extra "${4:-{\}}" \
    '{action: $a, router: $router, recipient_did: $did, created_at: $at} + $extra')" >"$TMP/request"
  resend "$1"
}
resend() { curl -s -o "$TMP/out" -w '%{http_code}' -X POST "$CHI/v1/inbox/$1" -H 'content-type: application/json' -d @"$TMP/request"; }
ids() { jq -r '[.messages[].message_id] | join(" ")' "$TMP/out"; }
K="$TMP/reader.pem"
for i in 1 2 3; do check "send to the reader" 202 "$(send "in$i" . "$READER")"; done
check "owner lists"            200 "$(inbox list "$K" "$READER")"
check "its messages, in order" "in1 in2 in3" "$(ids)"
check "a whole message"        "\"hi\" inform.test $SENDER false" "$(jq -r '.messages[0] | "\(.payload_json) \(.intent) \(.sender_did) \(.read)"' "$TMP/out")"
check "repeated list"          409 "$(resend list)"
check "an old used request"    200 "$(post "$OWNER" sql "INSERT INTO used_requests (signature, used_at) VALUES ('old', 1)")"
check "the sweep runs"         200 "$(post "$ROUTER" call/expire_messages "[]")"
check "still refused after it" 409 "$(resend list)"
post "$OWNER" sql "SELECT signature FROM used_requests" >/dev/null
check "only the old one is gone" "1 128" "$(jq -r '.[0].rows | "\(length) \(.[0][0] | length)"' "$TMP/out")"
check "list after in1"         200 "$(inbox list "$K" "$READER" '{"after":"in1"}')"
check "the rest"               "in2 in3" "$(ids)"
check "owner marks read"       200 "$(inbox read "$K" "$READER" '{"message_id":"in2"}')"
check "repeated read"          409 "$(resend read)"
check "list unread"            200 "$(inbox list "$K" "$READER" '{"unread_only":true}')"
check "without the read one"   "in1 in3" "$(ids)"
check "old request"            400 "$(inbox list "$K" "$READER" '{}' "$(($(date +%s%3N) - 301000))")"
check "signed by another DID"  400 "$(inbox list "$TMP/sender.pem" "$READER")"
check "another DID lists"      200 "$(inbox list "$TMP/sender.pem" "$SENDER")"
check "nothing"                "" "$(ids)"
check "another DID's cursor"   404 "$(inbox list "$TMP/sender.pem" "$SENDER" '{"after":"in1"}')"
check "another DID marks read" 404 "$(inbox read "$TMP/sender.pem" "$SENDER" '{"message_id":"in1"}')"
check "still unread"           "200 in1 in3" "$(inbox list "$K" "$READER" '{"unread_only":true}') $(ids)"
jq -c 'del(.signature)' "$TMP/request" >"$TMP/unsigned"; mv "$TMP/unsigned" "$TMP/request"
check "unsigned"               400 "$(resend list)"
# More than a page: straight into the table, because the router limits requests per minute.
for i in $(seq 100 150); do post "$ROUTER" call/write_agent_inbox "[\"p$i\",\"$SENDER\",\"did:a\",\"AA\",\"inform.x\",\"text/plain\",\"1\",7]" >/dev/null; done
check "first page"             "200 50 true" "$(inbox list "$TMP/sender.pem" "$SENDER") $(jq -r '"\(.messages | length) \(.has_more)"' "$TMP/out")"
check "same time, by id"       "200 p149 p150 false" "$(inbox list "$TMP/sender.pem" "$SENDER" '{"after":"p148"}') $(ids) $(jq .has_more "$TMP/out")"

big=$(head -c 300000 /dev/zero | tr '\0' x)
for i in 1 2 3 4 5; do printf '["big%s","did:chi:%064d","did:a","AA","inform.x","%s","1",%s]' $i 1 "$big" $i >"$TMP/big"
  curl -s -o /dev/null -X POST "$DB/call/write_agent_inbox" -H "authorization: Bearer $ROUTER" -H 'content-type: application/json' -d @"$TMP/big"; done
post "$ROUTER" call/list_inbox "$(printf '["did:chi:%064d",false,""]' 1)" >/dev/null
check "a large page is cut"    "4 true" "$(jq -r '.[1][1] | "\(.[0] | length) \(.[1])"' "$TMP/out")"

echo "== repeated and backdated messages"
ack() { curl -s "$CHI/v1/status/$1"; }
count_since() { post "$ROUTER" call/count_messages_since "[\"$SENDER\",\"did:chi:b\",$1]" >/dev/null; jq -c . "$TMP/out"; }
FIRST=$(ack t1) SINCE=$(date +%s%3N)
check "repeated ID refused" "409 DUPLICATE_MESSAGE" "$(send t1) $(jq -r .error "$TMP/sent")"
check "first status unchanged" "$FIRST" "$(ack t1)"
check "ten at once, one accepted" "1 202 9 409" "$(for _ in $(seq 10); do echo "$(send t3)" & done | sort | uniq -c | xargs)"
check "backdated, accepted" 202 "$(send t4 . did:chi:b 240000)"
check "both counted by arrival" "[0,2]" "$(count_since "$SINCE")"
check "expired is an error" 530 "$(post "$ROUTER" call/submit_message '["t5","did:a","AA","did:b","inform.x",1,1,"text/plain",1,2,"n",""]')"

echo "== table access"
for t in messages message_threads agent_inbox used_requests preference_cache authorized_routers; do
  check "$t private" 400 "$(post "$OTHER" sql "SELECT * FROM $t")"
done
for t in acks router_nodes; do check "$t public" 200 "$(post "$OTHER" sql "SELECT * FROM $t")"; done

echo "== removed router"
check "owner removes the router" 200 "$(post "$OWNER" sql "DELETE FROM authorized_routers WHERE identity = $ROUTER_ID")"
check "send refused" 503 "$(send t2)"

echo
if [ "$FAILS" -gt 0 ]; then echo "$FAILS failed"; exit 1; fi
echo "all passed"
