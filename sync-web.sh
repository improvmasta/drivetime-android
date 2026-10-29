#!/usr/bin/env bash
# Build the phone SPA and copy it into the APK's bundled assets.
# Nothing is published; ship.sh is a separate, explicitly requested step.
set -euo pipefail
cd "$(dirname "$0")"

VITE_BASE=/assets/web/ npm --prefix web run build

dest=app/src/main/assets/web
test -f web/dist/index.html
rm -rf -- "$dest"
mkdir -p -- "$dest"
cp -a web/dist/. "$dest/"
test -f "$dest/index.html"
printf 'Bundled %s files in %s\n' "$(find "$dest" -type f | wc -l)" "$dest"
