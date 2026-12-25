#!/usr/bin/env bash
# The Tauri Linux prerequisites, for the `unit` and `treehouse_native_variants` jobs in flagship.yml.
# The download is bounded and retried: completed archives stay, so a second attempt fetches the rest.
# The install then runs once from those archives. Killing or repeating dpkg is not safe.
# The calling step has already run `apt-get update` (apt_archive_cache.sh).
set -euo pipefail

packages=(
  libwebkit2gtk-4.1-dev
  build-essential
  curl
  wget
  file
  libxdo-dev
  libssl-dev
  libayatana-appindicator3-dev
  librsvg2-dev
)
"$(dirname "$0")/retry_download.sh" "Tauri apt download" 2 400 sudo apt-get install -y --download-only "${packages[@]}"
sudo apt-get install -y --no-download "${packages[@]}"
