#!/usr/bin/env bash
# VoiceScript Studio launcher for macOS and Linux (used by start-macos.command
# and start-linux.sh). On the first launch it downloads a private copy of
# Node.js into launcher/runtime (unless Node.js 18+ is installed already);
# launcher/server.mjs then downloads the AI engine and models and starts the app.
set -u

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR" || exit 1
NODE_VERSION="v24.24.0"
RUNTIME="$APP_DIR/launcher/runtime"
# Node's own downloads follow HTTPS_PROXY / HTTP_PROXY when a proxy is set.
if [ -n "${HTTPS_PROXY:-}${https_proxy:-}${HTTP_PROXY:-}${http_proxy:-}" ]; then export NODE_USE_ENV_PROXY=1; fi

pause_and_exit() {
  echo
  if [ -t 0 ]; then printf "Press Enter to close this window..."; read -r _; fi
  exit "${1:-1}"
}
fail() { echo; echo "ERROR: $*"; pause_and_exit 1; }
node_ok() { "$1" -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' >/dev/null 2>&1; }
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fL --retry 3 --progress-bar -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -O "$2" "$1"
  else fail "Neither curl nor wget is installed, so Node.js cannot be downloaded. Install one of them (or Node.js 18+) and start again."
  fi
}

NODE=""
if [ -x "$RUNTIME/bin/node" ] && node_ok "$RUNTIME/bin/node"; then NODE="$RUNTIME/bin/node"
elif command -v node >/dev/null 2>&1 && node_ok node; then NODE="$(command -v node)"
fi

if [ -z "$NODE" ]; then
  case "$(uname -s)" in
    Linux) OS=linux ;;
    Darwin) OS=darwin ;;
    *) fail "This launcher supports macOS and Linux (found $(uname -s)). On Windows use start-windows.bat." ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) ARCH=x64 ;;
    arm64|aarch64) ARCH=arm64 ;;
    *) fail "Unsupported processor: $(uname -m). Install Node.js 18+ yourself, then start again." ;;
  esac
  NAME="node-$NODE_VERSION-$OS-$ARCH"
  BASE="https://nodejs.org/dist/$NODE_VERSION"
  echo
  echo "First launch: downloading Node.js $NODE_VERSION (about 30-50 MB) into launcher/runtime."
  echo "It is used only by VoiceScript and nothing is installed on the system."
  TMP="$(mktemp -d 2>/dev/null || mktemp -d -t voicescript)" || fail "Could not create a temporary folder."
  fetch "$BASE/$NAME.tar.gz" "$TMP/$NAME.tar.gz" || fail "Could not download Node.js. Check the internet connection and start again."
  fetch "$BASE/SHASUMS256.txt" "$TMP/SHASUMS256.txt" >/dev/null 2>&1 || fail "Could not download the Node.js checksums."
  WANT="$(grep " $NAME.tar.gz\$" "$TMP/SHASUMS256.txt" | awk '{print $1}')"
  if command -v sha256sum >/dev/null 2>&1; then GOT="$(sha256sum "$TMP/$NAME.tar.gz" | awk '{print $1}')"
  else GOT="$(shasum -a 256 "$TMP/$NAME.tar.gz" | awk '{print $1}')"; fi
  if [ -z "$WANT" ] || [ "$WANT" != "$GOT" ]; then rm -rf "$TMP"; fail "The Node.js download is damaged (checksum mismatch). Start again."; fi
  tar -xzf "$TMP/$NAME.tar.gz" -C "$TMP" || fail "Could not unpack Node.js."
  rm -rf "$RUNTIME"
  mv "$TMP/$NAME" "$RUNTIME" || fail "Could not move Node.js into launcher/runtime."
  rm -rf "$TMP"
  NODE="$RUNTIME/bin/node"
  echo "Node.js is ready."
fi

"$NODE" "$APP_DIR/launcher/server.mjs" "$@"
STATUS=$?
# 130 / 143: stopped with Ctrl+C or by closing the window
if [ $STATUS -ne 0 ] && [ $STATUS -ne 130 ] && [ $STATUS -ne 143 ]; then pause_and_exit $STATUS; fi
exit 0
