#!/usr/bin/env bash
# VoiceScript Studio — start on Linux. Run it from a terminal:  ./start-linux.sh
# (or: bash start-linux.sh). The first launch downloads what the app needs.
exec bash "$(cd "$(dirname "$0")" && pwd)/launcher/start.sh" "$@"
