#!/usr/bin/env bash
# probe.sh — can someone register rules, get a message and read it? For a monitor: silent and 0 when it all works.
#
# diagnose.sh looks deeper, but makes a new recipient each run and needs ssh. This one can run every few minutes: it keeps
# two keys of its own in CHI_PROBE_DIR (made on the first run), and marks its message as read.
#
#   CHI_PROBE_DIR=/some/dir scripts/probe.sh     needs curl, jq, openssl 3
set -uo pipefail
cd "$(dirname "$0")" && source ./sign.sh
URL=${CHI_URL:-https://chi.delivery}
DIR=${CHI_PROBE_DIR:?"set CHI_PROBE_DIR to a directory for its two keys"}
umask 077
mkdir -p "$DIR" || exit 1
for who in sender reader; do [ -s "$DIR/$who.key" ] || new_key "$DIR/$who.key" || exit 1; done
from=$(key_did "$DIR/sender.key") to=$(key_did "$DIR/reader.key")
id="probe-$(date +%s)-$$"

fail() { echo "probe: $1: ${2:-no answer}" | head -c 600 >&2; echo >&2; exit 1; }
# path, key, JSON without created_at → the answer
post() {
  curl -s -m 10 "$URL$1" -H 'content-type: application/json' \
    -d "$(sign_envelope "$2" "$(jq -c --argjson now "$(date +%s%3N)" '. + {created_at: $now}' <<<"$3")")"
}

out=$(post /v1/preferences "$DIR/reader.key" "$(jq -nc --arg to "$to" '{action: "preferences.put", recipient_did: $to,
  default_policy: "block", rules: [{sender_type: "AA", intent: "inform", allowed_channels: ["agent-inbox"]}]}')")
jq -e --arg to "$to" '.recipient_did == $to' <<<"$out" >/dev/null 2>&1 || fail "rules were not stored" "$out"

message() { jq -nc --arg id "$1" --arg from "$from" --arg to "$to" --arg intent "$2" '{version: "1.0", message_id: $id, sender_did: $from,
  sender_type: "AA", recipient_did: $to, intent: $intent, payload: "probe", payload_type: "text/plain", ttl_seconds: 600}'; }
out=$(post /v1/send "$DIR/sender.key" "$(message "$id-no" collect.probe)")
[ "$(jq -r .error <<<"$out" 2>/dev/null)" = PERMISSION_DENIED ] || fail "a message the rules forbid was not refused" "$out"
out=$(post /v1/send "$DIR/sender.key" "$(message "$id" inform.probe)")
[ "$(jq -r .status <<<"$out" 2>/dev/null)" = delivered ] || fail "the message was not delivered" "$out"

inbox() { post "/v1/inbox/$1" "$DIR/reader.key" "$(jq -nc --arg a "inbox.$1" --arg url "$URL" --arg to "$to" "{action: \$a, router: \$url, recipient_did: \$to} + $2")"; }
out=$(inbox list '{unread_only: true}')
jq -e --arg id "$id" 'any(.messages[]; .message_id == $id)' <<<"$out" >/dev/null 2>&1 || fail "the message is not in the inbox" "$out"
out=$(inbox read "{message_id: \"$id\"}")
[ "$(jq -r .read <<<"$out" 2>/dev/null)" = true ] || fail "the message could not be marked as read" "$out"
