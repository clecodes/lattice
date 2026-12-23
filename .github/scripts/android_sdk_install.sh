#!/usr/bin/env bash
# ONE attempt at installing the NDK, platform and build tools the Android jobs use. The steps in
# flagship.yml run it through retry_download.sh, which gives each attempt its time limit.
set -euo pipefail

: "${ANDROID_HOME:?ANDROID_HOME is not set}"
ndk="$ANDROID_HOME/ndk/27.1.12297006"

# A precaution against an unzip killed part way: a directory without package.xml is not an installed
# package, so fetch it again. Not observed on a hosted runner.
if [ -d "$ndk" ] && [ ! -f "$ndk/package.xml" ]; then
  rm -rf "$ndk"
fi
echo y | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --install \
  "ndk;27.1.12297006" "platforms;android-36" "build-tools;36.0.0" > /dev/null
# sdkmanager can exit 0 without having unpacked the NDK.
test -f "$ndk/source.properties"
