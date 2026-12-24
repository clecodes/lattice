#!/usr/bin/env bash
# ONE attempt at installing the NDK, platform and build tools the Android jobs use. The steps in
# flagship.yml run it through retry_download.sh, which gives each attempt its time limit.
set -euo pipefail

: "${ANDROID_HOME:?ANDROID_HOME is not set}"
# sdkmanager names: the path of each under ANDROID_HOME is the name with ';' as '/'.
packages=("ndk;27.1.12297006" "platforms;android-36" "build-tools;36.0.0")

# A precaution against an unzip killed part way: a directory without package.xml is not an installed
# package, so fetch it again. Not observed on a hosted runner.
for package in "${packages[@]}"; do
  dir="$ANDROID_HOME/${package/;//}"
  if [ -d "$dir" ] && [ ! -f "$dir/package.xml" ]; then
    rm -rf "$dir"
  fi
done
echo y | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --install "${packages[@]}" > /dev/null
# sdkmanager can exit 0 without having unpacked a package.
for package in "${packages[@]}"; do
  test -f "$ANDROID_HOME/${package/;//}/package.xml"
done
test -f "$ANDROID_HOME/ndk/27.1.12297006/source.properties"
