#!/usr/bin/env bash
# VoiceScript Studio — start on macOS. Double-click this file (the first time:
# right-click → Open, because it was downloaded from the internet).
# It opens a Terminal window; the first launch downloads what the app needs.
exec bash "$(cd "$(dirname "$0")" && pwd)/launcher/start.sh" "$@"
