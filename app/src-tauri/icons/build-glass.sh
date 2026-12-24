#!/bin/bash
# Compile Prism.icon, the layered macOS 26 icon, to Assets.car, and draw it in every
# appearance. Needs Xcode 26; without it, take both from the "App icon" workflow.
# usage: build-glass.sh <output folder>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "${1:?usage: build-glass.sh <output folder>}"
out=$(cd "$1" && pwd)

# The same arguments as Tauri's bundler gives a .icon file.
xcrun actool "$here/Prism.icon" --compile "$out" --app-icon Prism --include-all-app-icons \
  --platform macosx --target-device mac --minimum-deployment-target 26.0 \
  --development-region en --enable-on-demand-resources NO \
  --output-partial-info-plist "$out/partial.plist" \
  --output-format human-readable-text --notices --warnings --errors
test -s "$out/Assets.car"

ictool="$(xcode-select -p)/../Applications/Icon Composer.app/Contents/Executables/ictool"
for look in Default Dark ClearLight ClearDark TintedLight TintedDark; do
  "$ictool" "$here/Prism.icon" --export-image --output-file "$out/$look.png" \
    --platform macOS --rendition "$look" --width 512 --height 512 --scale 2
done
