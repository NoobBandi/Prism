#!/usr/bin/env bash
# Installs what the Linux bundles need. Package lists and packages are kept in
# ~/apt-cache, which CI caches. The mirror is always asked for newer versions
# first: the AppImage ships WebKitGTK, so an old one must not come from a cache.
set -euo pipefail
dir="$HOME/apt-cache"
mkdir -p "$dir/lists/partial" "$dir/archives/partial"
apt=(sudo apt-get
  -o "Dir::State::lists=$dir/lists" -o "Dir::Cache::archives=$dir/archives"
  -o APT::Keep-Downloaded-Packages=true -o APT::Sandbox::User=root
  -o Acquire::Retries=3)
"${apt[@]}" update
"${apt[@]}" install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libdbus-1-dev pkg-config
"${apt[@]}" autoclean
sudo chown -R "$(id -u):$(id -g)" "$dir"
