#!/bin/sh
# Stable code signing for local macOS builds.
#
# `tauri build` signs ad hoc, so every rebuild is a different app to macOS
# and the keychain asks for your password again for every saved API key.
# Signing local builds with one self-signed certificate keeps the app's
# identity the same across rebuilds: answer "Always Allow" once per key and
# later builds are no longer asked.
#
#   scripts/macos-dev-signing.sh setup        once: make the certificate (asks for your password once, to trust it for code signing)
#   scripts/macos-dev-signing.sh sign <app>   re-sign a built Prism.app
#   scripts/macos-dev-signing.sh build        tauri build --debug, then sign
#   scripts/macos-dev-signing.sh remove       delete the certificate and its keychain
#
# The certificate lives in its own keychain under
# ~/Library/Application Support/dev.prism.signing (not in your login keychain)
# and is trusted for code signing only. Never use it for releases.
set -eu

NAME="Prism Local Development"
DIR="$HOME/Library/Application Support/dev.prism.signing"
KC="$DIR/prism-dev.keychain-db"
PW_FILE="$DIR/keychain-password"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

die() { echo "error: $*" >&2; exit 1; }
[ "$(uname)" = Darwin ] || die "macOS only"

fingerprint() {
  openssl x509 -in "$DIR/cert.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g'
}

unlock() {
  [ -f "$KC" ] || die "run '$0 setup' first"
  security unlock-keychain -p "$(cat "$PW_FILE")" "$KC"
}

with_keychain() {
  # codesign only finds identities in keychains on the search list: add ours
  # for the duration of the command, then put the list back as it was.
  orig=$(security list-keychains -d user | tr -d '"' | xargs)
  # shellcheck disable=SC2086
  security list-keychains -d user -s $orig "$KC"
  set +e
  "$@"
  rc=$?
  set -e
  # shellcheck disable=SC2086
  security list-keychains -d user -s $orig
  return $rc
}

setup() {
  if [ -f "$KC" ]; then echo "already set up ($KC)"; return; fi
  mkdir -p "$DIR"; chmod 700 "$DIR"
  umask 077
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  cat > "$tmp/cert.cnf" <<EOF
[req]
distinguished_name=dn
prompt=no
[dn]
CN=$NAME
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$tmp/key.pem" -out "$DIR/cert.pem" \
    -config "$tmp/cert.cnf" -extensions ext 2>/dev/null
  p12pw=$(openssl rand -hex 16)
  openssl pkcs12 -export -legacy -inkey "$tmp/key.pem" -in "$DIR/cert.pem" -out "$tmp/id.p12" -passout "pass:$p12pw" 2>/dev/null \
    || openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$DIR/cert.pem" -out "$tmp/id.p12" -passout "pass:$p12pw"
  openssl rand -hex 24 > "$PW_FILE"
  security create-keychain -p "$(cat "$PW_FILE")" "$KC"
  security set-keychain-settings "$KC"   # no auto-lock
  unlock
  security import "$tmp/id.p12" -k "$KC" -P "$p12pw" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple: -s -k "$(cat "$PW_FILE")" "$KC" >/dev/null
  echo "Trusting \"$NAME\" for code signing (macOS asks for your password)…"
  security add-trusted-cert -p codeSign -k "$KC" "$DIR/cert.pem"
  echo "done: $(fingerprint) \"$NAME\""
}

sign() {
  app="$1"
  [ -d "$app" ] || die "no app at $app"
  unlock
  with_keychain codesign --force --deep --sign "$(fingerprint)" "$app"
  codesign --verify --deep "$app"
  echo "signed $app"
  codesign -dr - "$app" 2>&1 | tail -1
}

case "${1:-}" in
  setup) setup ;;
  sign) [ $# -eq 2 ] || die "usage: $0 sign <app>"; sign "$2" ;;
  build)
    (cd "$ROOT/app" && CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target-app}" npx tauri build --debug)
    sign "${CARGO_TARGET_DIR:-$ROOT/target-app}/debug/bundle/macos/Prism.app"
    ;;
  remove)
    [ -f "$DIR/cert.pem" ] && security remove-trusted-cert "$DIR/cert.pem" 2>/dev/null || true
    [ -f "$KC" ] && security delete-keychain "$KC" || true
    rm -rf "$DIR"
    echo "removed"
    ;;
  *) sed -n '2,22p' "$0"; exit 2 ;;
esac
