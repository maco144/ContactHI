# sign.sh — sign CHI envelopes from bash (sourced by the other scripts).
# Needs openssl 3 and jq. Independent of the SDK, so it also checks the spec.

new_key() { openssl genpkey -algorithm ed25519 -out "$1"; } # key file
hex() { od -An -v -tx1 | tr -d ' \n'; }
key_did() { # key file → did:chi:<public key>
  echo "did:chi:$(openssl pkey -in "$1" -pubout -outform DER | tail -c 32 | hex)"
}
sign_envelope() { # key file, unsigned envelope → signed envelope (protocol-spec.md §6.6)
  local canonical signature
  canonical=$(mktemp)
  jq -cjS . <<<"$2" >"$canonical"
  signature=$(openssl pkeyutl -sign -rawin -inkey "$1" -in "$canonical" | hex)
  rm -f "$canonical"
  jq -c --arg s "$signature" '. + {signature: $s}' <<<"$2"
}
