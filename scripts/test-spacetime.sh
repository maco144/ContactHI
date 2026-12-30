#!/usr/bin/env bash
# test-spacetime.sh — module + router against a throwaway local SpacetimeDB.
#
# Checks that the module validates its caller, that private tables stay private,
# and that signed preferences → send → status → inbox works for an authorized router.
#
# Usage: STDB_BIN=/path/to/spacetimedb-standalone scripts/test-spacetime.sh
#   Engine 2.0.4: the spacetime-*.tar.gz asset of the SpacetimeDB v2.0.4 release.
#   Needs cargo (wasm32-unknown-unknown), node, curl, jq, openssl 3, a C compiler. Touches no real database.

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

# The engine's wall clock can be moved on (scripts/clock-shift.c): SQL cannot set an Option column.
cc -shared -fPIC -O2 -o "$TMP/clock-shift.so" scripts/clock-shift.c -ldl
shift_clock() { printf '%020d' "$1" | dd of="$TMP/shift" conv=notrunc status=none; } # seconds
shift_clock 0
CLOCK_SHIFT_FILE="$TMP/shift" LD_PRELOAD="$TMP/clock-shift.so" "$STDB_BIN" start --listen-addr "127.0.0.1:$STDB_PORT" --data-dir "$TMP/data" --non-interactive \
  --jwt-pub-key-path "$TMP/pub" --jwt-priv-key-path "$TMP/priv" >"$TMP/engine.log" 2>&1 & PIDS+=($!)
wait_for "$STDB/v1/ping"
for who in owner router other; do curl -s -X POST "$STDB/v1/identity" >"$TMP/$who.json"; done
token() { jq -r .token "$TMP/$1.json"; }
OWNER=$(token owner) ROUTER=$(token router) OTHER=$(token other)
ROUTER_ID="0x$(jq -r .identity "$TMP/router.json")"
curl -sf -o /dev/null -X PUT "$DB" -H "authorization: Bearer $OWNER" --data-binary @"$WASM"

CALLS=( # every reducer, with well-formed arguments
  'submit_message ["x","did:a","AA","did:b","inform.x",1,300,"text/plain",1,99999999999999,"n",""]'
  'submit_message_within_limit ["x","did:a","AA","did:b","inform.x",1,300,"text/plain",1,99999999999999,"n","",1,0]'
  'update_ack ["x","read",{"none":[]},{"none":[]}]'
  'cache_preferences ["did:b","[]","block",300]'
  'register_node ["n","http://x"]'
  'write_agent_inbox ["x","did:b","did:a","AA","inform.x","text/plain","1",1]'
  'expire_messages []'
  'repair_delivered_acks []'
  'delete_old_messages [1]'
)
PROCEDURES=( # every procedure; a refusal is HTTP 200 with [1, reason]
  'count_messages_since ["did:chi:a","did:chi:b",0]'
  'sender_month ["did:chi:a"]'
  'put_preferences ["did:b","{}",1]'
  'get_preferences ["did:b"]'
  'use_request ["x"]'
  'list_inbox ["did:b",false,""]'
  'mark_inbox_read ["did:b","x"]'
  'delete_message ["did:b","x"]'
  'delete_recipient ["did:b",1]'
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

echo "== authorized router: preferences, send, status"
check "owner authorizes the router" 200 "$(post "$OWNER" sql "$ADD")"
export SPACETIMEDB_URL="$STDB" SPACETIMEDB_DB=contacthi SPACETIMEDB_TOKEN="$ROUTER"
env PORT="$CHI_PORT" NODE_ENDPOINT_URL="$CHI" NULLCONE_URL=http://127.0.0.1:9 \
  node router/router-node/dist/index.js >"$TMP/router.log" 2>&1 & PIDS+=($!)
wait_for "$CHI/v1/health"
check "ready" 200 "$(curl -s -o /dev/null -w '%{http_code}' "$CHI/v1/ready")"
for who in sender to reader; do new_key "$TMP/$who.pem"; done
SENDER=$(key_did "$TMP/sender.pem") TO=$(key_did "$TMP/to.pem") READER=$(key_did "$TMP/reader.pem")
prefs() { # key file, default_policy, created_at, rules → HTTP code
  curl -s -o "$TMP/out" -w '%{http_code}' -X POST "$CHI/v1/preferences" -H 'content-type: application/json' \
    -d "$(sign_envelope "$1" "$(jq -nc --arg did "$(key_did "$1")" --arg policy "$2" --argjson at "$3" --argjson rules "${4:-[]}" \
      '{action: "preferences.put", recipient_did: $did, created_at: $at, default_policy: $policy, rules: $rules}')")"
}
send() { # message_id, jq filter applied after signing, recipient, age in ms → HTTP code
  local envelope
  envelope=$(jq -nc --arg id "$1" --arg did "$SENDER" --arg to "${3:-$TO}" --argjson now "$(($(date +%s%3N) - ${4:-0}))" '{version: "1.0",
    message_id: $id, sender_did: $did, sender_type: "AA", recipient_did: $to, intent: "inform.test",
    payload: "hi", payload_type: "text/plain", created_at: $now, ttl_seconds: 300}')
  curl -s -o "$TMP/sent" -w '%{http_code}' -X POST "$CHI/v1/send" -H 'content-type: application/json' \
    -d "$(sign_envelope "$TMP/sender.pem" "$envelope" | jq -c "${2:-.}")"
}
check "no record"          "403 RECIPIENT_NOT_FOUND" "$(send t0) $(jq -r .reason "$TMP/sent")"
NOW=$(date +%s%3N)
check "register"           200 "$(prefs "$TMP/to.pem" block "$NOW")"
check "the record blocks"  "403 NO_MATCHING_RULE_DEFAULT_BLOCK" "$(send t0) $(jq -r .reason "$TMP/sent")"
check "a newer record"     200 "$(prefs "$TMP/to.pem" allow $((NOW + 1)))"
check "the same time"      409 "$(prefs "$TMP/to.pem" block $((NOW + 1)))"
check "an older record"    409 "$(prefs "$TMP/to.pem" block "$NOW")"
check "send, no signature" 400 "$(send t0 'del(.signature)')"
check "send, altered"      400 "$(send t0 '.payload = "ho"')"
check "send" 202 "$(send t1)"
check "status" "delivered agent-inbox" "$(curl -s "$CHI/v1/status/t1" | jq -r '"\(.status) \(.channel_used)"')"
check "rate-limit count" 1 "$(node -e '
  require("./router/router-node/dist/services/spacetime.js")
    .countMessagesInWindow(process.argv[1], process.argv[2], 86400).then(console.log)' "$SENDER" "$TO")"
check "delivered, counted once" '{"plan":null,"delivered":1}' "$(node -e '
  require("./router/router-node/dist/services/spacetime.js")
    .getSenderMonth(process.argv[1]).then((m) => console.log(JSON.stringify(m)))' "$SENDER")"
check "an ack delivered again" 200 "$(post "$ROUTER" call/update_ack '["t1","delivered",{"none":[]},{"none":[]}]')"
check "still counted once" "[0,[[1,[]],1]]" "$(post "$ROUTER" call/sender_month "[\"$SENDER\"]" >/dev/null; jq -c . "$TMP/out")"
check "the operator sets a plan" 200 "$(post "$OWNER" sql "INSERT INTO sender_plans (sender_did, plan) VALUES ('$SENDER', 'pro')")"
check "the plan is read" '{"plan":"pro","delivered":1}' "$(node -e '
  require("./router/router-node/dist/services/spacetime.js")
    .getSenderMonth(process.argv[1]).then((m) => console.log(JSON.stringify(m)))' "$SENDER")"

echo "== inbox"
check "the reader registers" 200 "$(prefs "$TMP/reader.pem" allow "$(date +%s%3N)")"
inbox() { # list|read|delete, key file, recipient_did, extra fields, created_at → HTTP code, body in $TMP/out
  sign_envelope "$2" "$(jq -nc --arg a "inbox.$1" --arg router "$CHI" --arg did "$3" --argjson at "${5:-$(date +%s%3N)}" --argjson extra "${4:-{\}}" \
    '{action: $a, router: $router, recipient_did: $did, created_at: $at} + $extra')" >"$TMP/request"
  resend "$1"
}
resend() { curl -s -o "$TMP/out" -w '%{http_code}' -X POST "$CHI/v1/inbox/$1" -H 'content-type: application/json' -d @"$TMP/request"; }
ids() { jq -r '[.messages[].message_id] | join(" ")' "$TMP/out"; }
K="$TMP/reader.pem"
KEY=${READER#did:chi:} i=0
for spelling in "$READER" "did:cosmos:hub:$KEY" "$READER#AA"; do
  i=$((i + 1)); check "send to the reader" 202 "$(send "in$i" . "$spelling")"; done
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

ack() { curl -s "$CHI/v1/status/$1"; }

echo "== deletion"
check "another DID deletes"    404 "$(inbox delete "$TMP/sender.pem" "$SENDER" '{"message_id":"in1"}')"
check "signed by another key"  400 "$(inbox delete "$TMP/sender.pem" "$READER" '{"message_id":"in1"}')"
check "the owner deletes in1"  200 "$(inbox delete "$K" "$READER" '{"message_id":"in1"}')"
check "repeated delete"        409 "$(resend delete)"
check "in1 is gone"            "200 in2 in3" "$(inbox list "$K" "$READER") $(ids)"
post "$OWNER" sql "SELECT message_id FROM messages WHERE message_id = 'in1'" >/dev/null
check "and its record"         0 "$(jq '.[0].rows | length' "$TMP/out")"
check "its ack stays"          delivered "$(curl -s "$CHI/v1/status/in1" | jq -r .status)"
check "its id stays used"      "409 DUPLICATE_MESSAGE" "$(send in1 . "$READER") $(jq -r .error "$TMP/sent")"
new_key "$TMP/gone.pem"; GONE=$(key_did "$TMP/gone.pem") OLD_AT=$(date +%s%3N)
check "a recipient registers"  200 "$(prefs "$TMP/gone.pem" allow "$OLD_AT")"
check "and gets a message"     202 "$(send g1 . "$GONE")"
sign_envelope "$TMP/gone.pem" "$(jq -nc --arg router "$CHI" --arg did "$GONE" --argjson at "$(date +%s%3N)" \
  '{action: "recipient.delete", router: $router, recipient_did: $did, created_at: $at}')" >"$TMP/request"
resend_all() { curl -s -o "$TMP/out" -w '%{http_code}' -X POST "$CHI/v1/recipient/delete" -H 'content-type: application/json' -d @"$TMP/request"; }
check "it deletes everything"  "200 1" "$(resend_all) $(jq .messages_deleted "$TMP/out")"
check "repeated"               409 "$(resend_all)"
check "refused as unknown"     "403 RECIPIENT_NOT_FOUND" "$(send g2 . "$GONE") $(jq -r .reason "$TMP/sent")"
check "an old record"          409 "$(prefs "$TMP/gone.pem" allow "$OLD_AT")"
check "still refused"          "403 RECIPIENT_NOT_FOUND" "$(send g3 . "$GONE") $(jq -r .reason "$TMP/sent")"
for t in messages agent_inbox; do
  post "$OWNER" sql "SELECT message_id FROM $t WHERE recipient_did = '$GONE'" >/dev/null
  check "nothing left in $t" 0 "$(jq '.[0].rows | length' "$TMP/out")"
done
check "a new record"           200 "$(prefs "$TMP/gone.pem" allow "$(($(date +%s%3N) + 1000))")"

echo "== expiry"
soon() { # message_id → submit_message arguments that expire in 1.5 s
  printf '["%s","did:a","AA","did:b","inform.x",1,1,"text/plain",1,%s,"n",""]' "$1" "$(($(date +%s%3N) + 1500))"; }
for id in e-pending e-delivered e-failed; do check "submit $id" 200 "$(post "$ROUTER" call/submit_message "$(soon $id)")"; done
post "$ROUTER" call/update_ack '["e-delivered","delivered",{"some":"agent-inbox"},{"none":[]}]' >/dev/null
post "$ROUTER" call/update_ack '["e-failed","failed",{"none":[]},{"some":"CHANNEL_UNAVAILABLE"}]' >/dev/null
check "pending, not deletable" "[0,false]" "$(post "$ROUTER" call/delete_message '["did:b","e-pending"]' >/dev/null; jq -c . "$TMP/out")"
sleep 2
check "the sweep runs"         200 "$(post "$ROUTER" call/expire_messages "[]")"
check "pending expires"        "expired TTL_ELAPSED" "$(ack e-pending | jq -r '"\(.status) \(.error)"')"
check "delivered stays"        "delivered agent-inbox" "$(ack e-delivered | jq -r '"\(.status) \(.channel_used)"')"
check "failed stays"           failed "$(ack e-failed | jq -r .status)"
check "an earlier sweep's mistake" 200 "$(post "$OWNER" sql "UPDATE acks SET status = 'expired' WHERE message_id = 'e-delivered'")"
check "the repair runs"        200 "$(post "$ROUTER" call/repair_delivered_acks "[]")"
check "delivered again"        "delivered null" "$(ack e-delivered | jq -r '"\(.status) \(.error)"')"
check "really expired stays"   expired "$(ack e-pending | jq -r .status)"
check "a second repair"        200 "$(post "$ROUTER" call/repair_delivered_acks "[]")"
check "changes nothing"        "delivered expired" "$(ack e-delivered | jq -r .status) $(ack e-pending | jq -r .status)"

echo "== repeated and backdated messages"
count_since() { post "$ROUTER" call/count_messages_since "[\"$SENDER\",\"$TO\",$1]" >/dev/null; jq -c . "$TMP/out"; }
FIRST=$(ack t1) SINCE=$(date +%s%3N)
check "repeated ID refused" "409 DUPLICATE_MESSAGE" "$(send t1) $(jq -r .error "$TMP/sent")"
check "first status unchanged" "$FIRST" "$(ack t1)"
check "ten at once, one accepted" "1 202 9 409" "$(for _ in $(seq 10); do echo "$(send t3)" & done | sort | uniq -c | xargs)"
check "backdated, accepted" 202 "$(send t4 . "$TO" 240000)"
check "both counted by arrival" "[0,2]" "$(count_since "$SINCE")"
check "expired is an error" 530 "$(post "$ROUTER" call/submit_message '["t5","did:a","AA","did:b","inform.x",1,1,"text/plain",1,2,"n",""]')"

echo "== rate limit"
new_key "$TMP/limited.pem"; LIMITED=$(key_did "$TMP/limited.pem")
check "at most 3 messages" 200 "$(prefs "$TMP/limited.pem" block "$(date +%s%3N)" '[{"sender_type": "AA", "intent": "inform",
  "allowed_channels": ["agent-inbox"], "rate_limit": {"count": 3, "period_seconds": 7776000}}]')"
check "ten at once, three accepted" "3 202 7 429" "$(for i in $(seq 10); do echo "$(send "l$i" . "$LIMITED")" & done | sort | uniq -c | xargs)"
post "$OWNER" sql "SELECT message_id FROM messages WHERE recipient_did = '$LIMITED'" >/dev/null
STORED=$(jq -r '.[0].rows[][0]' "$TMP/out" | sort | xargs)
check "three stored" 3 "$(wc -w <<<"$STORED")"
post "$OWNER" sql "SELECT message_id FROM agent_inbox WHERE recipient_did = '$LIMITED'" >/dev/null
check "the same three delivered" "$STORED" "$(jq -r '.[0].rows[][0]' "$TMP/out" | sort | xargs)"
check "no ack for the refused" 3 "$(for i in $(seq 10); do curl -s -o /dev/null -w '%{http_code}\n' "$CHI/v1/status/l$i"; done | grep -c 200)"
check "repeated, limit used up" "409 DUPLICATE_MESSAGE" "$(send "${STORED%% *}" . "$LIMITED") $(jq -r .error "$TMP/sent")"

echo "== old messages"
KEEP=7776000000 NOW=$(date +%s%3N) # 90 days in ms, as MESSAGE_KEEP_SECONDS
old() { # message_id, accepted this long ago, reply_to → submit_message, failed: never delivered
  post "$ROUTER" call/submit_message "$(printf '["%s","did:old","AA","did:b","inform.x",1,300,"text/plain",%s,%s,"n","%s"]' \
    "$1" "$((NOW - $2))" "$((NOW + 300000))" "$3")" >/dev/null
  post "$ROUTER" call/write_agent_inbox "[\"$1\",\"did:b\",\"did:old\",\"AA\",\"inform.x\",\"text/plain\",\"1\",$NOW]" >/dev/null
}
rows() { post "$OWNER" sql "SELECT message_id FROM $1 WHERE message_id = '$2'" >/dev/null; jq '.[0].rows | length' "$TMP/out"; }
old o-89 $((KEEP - 86400000)) "" && old o-90 $((KEEP + 1000)) o-89 && old o-del $((KEEP + 86400000)) ""
for id in o-89 o-90; do post "$ROUTER" call/update_ack "[\"$id\",\"failed\",{\"none\":[]},{\"some\":\"CHANNEL_UNAVAILABLE\"}]" >/dev/null; done
post "$ROUTER" call/update_ack '["o-del","delivered",{"some":"agent-inbox"},{"none":[]}]' >/dev/null
month() { post "$ROUTER" call/sender_month '["did:old"]' >/dev/null; jq -c . "$TMP/out"; }
MONTH=$(month)
check "o-del counted"            "[0,[[1,[]],1]]" "$MONTH"
post "$OWNER" sql "SELECT COUNT(*) AS n FROM messages WHERE created_at <= $((NOW - KEEP))" >/dev/null
# At most what goes: o-90, o-del, and e-* above (accepted at 1); o-del and e-delivered stay.
check "counted beforehand (README)" 5 "$(jq '.[0].rows[0][0]' "$TMP/out")"
check "the sweep deletes"        200 "$(post "$ROUTER" call/delete_old_messages "[$KEEP]")"
check "90 days: gone"            "0 0 0" "$(rows messages o-90) $(rows agent_inbox o-90) $(rows message_threads o-90)"
check "89 days: stays"           "1 1" "$(rows messages o-89) $(rows agent_inbox o-89)"
check "accepted 91 days ago, delivered now: stays" "1 1" "$(rows messages o-del) $(rows agent_inbox o-del)"
check "an inbox entry without a message goes" "0 0" "$(rows agent_inbox p100) $(rows agent_inbox big1)"
check "its ack stays as it was"  "failed CHANNEL_UNAVAILABLE" "$(ack o-90 | jq -r '"\(.status) \(.error)"')"
check "its id stays used"        530 "$(post "$ROUTER" call/submit_message '["o-90","did:old","AA","did:b","inform.x",1,300,"text/plain",1,99999999999999,"n",""]')"
check "also through the router"  "409 DUPLICATE_MESSAGE" "$(send o-90) $(jq -r .error "$TMP/sent")"
check "a 1 ms keep is held to 90 days" 200 "$(post "$ROUTER" call/delete_old_messages "[1]")"
check "89 days and delivered now: both stay" "1 1 1 1" "$(rows messages o-del) $(rows agent_inbox o-del) $(rows messages o-89) $(rows agent_inbox o-89)"
# The owner moves o-89's acceptance 90 days back. o-del's delivery cannot be moved the same
# way (SQL in engine 2.0.4 has no literal for an Option column), so the engine's clock moves
# 90 days on for the next sweep, as if the time passed, and back.
check "the owner backdates o-89"   200 "$(post "$OWNER" sql "UPDATE messages SET created_at = $((NOW - KEEP - 1000)) WHERE message_id = 'o-89'")"
shift_clock $(((KEEP + 1000) / 1000))
check "the engine's clock is 90 days on" true "$(post "$ROUTER" call/register_node '["clock","http://x"]' >/dev/null
  post "$OWNER" sql "SELECT last_seen FROM router_nodes WHERE node_id = 'clock'" >/dev/null; jq ".[0].rows[0][0] > $((NOW + KEEP))" "$TMP/out")"
check "the next sweep, 90 days on" 200 "$(post "$ROUTER" call/delete_old_messages "[$KEEP]")"
shift_clock 0
check "delivered and unread: gone" "0 0 0 0" "$(rows messages o-del) $(rows agent_inbox o-del) $(rows messages o-89) $(rows agent_inbox o-89)"
check "its ack stays delivered"  "delivered agent-inbox" "$(ack o-del | jq -r '"\(.status) \(.channel_used)"')"
check "the month's count stays"  "$MONTH" "$(month)"

echo "== table access"
for t in messages message_threads agent_inbox used_requests preferences preference_cache deleted_recipients authorized_routers sender_usage sender_plans; do
  check "$t private" 400 "$(post "$OTHER" sql "SELECT * FROM $t")"
done
for t in acks router_nodes; do check "$t public" 200 "$(post "$OTHER" sql "SELECT * FROM $t")"; done

echo "== a record changed in the database"
check "owner of the database edits it" 200 "$(post "$OWNER" sql "UPDATE preferences SET record_json = '{}' WHERE recipient_did = '$TO'")"
check "send refused" "403 PREFERENCES_INVALID" "$(send t6) $(jq -r .reason "$TMP/sent")"

echo "== removed router"
check "owner removes the router" 200 "$(post "$OWNER" sql "DELETE FROM authorized_routers WHERE identity = $ROUTER_ID")"
check "send refused" "503 REGISTRY_UNAVAILABLE" "$(send t2) $(jq -r .error "$TMP/sent")"

echo
if [ "$FAILS" -gt 0 ]; then echo "$FAILS failed"; exit 1; fi
echo "all passed"
