#!/bin/bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin || $# -ne 2 ]]; then
  echo "Run on macOS: bash packaging/macos/build.sh arm64|x64 OUTPUT_DIRECTORY" >&2
  exit 2
fi
arch="$1"
case "$arch" in
  arm64)
    cpu=arm64
    sha=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd
    ;;
  x64)
    cpu=x86_64
    sha=977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7
    ;;
  *) echo "Unknown architecture: $arch" >&2; exit 2 ;;
esac
if [[ "$(uname -m)" != "$cpu" ]]; then
  echo "This package must be built on a native $cpu runner." >&2
  exit 1
fi
packaging="$(cd "$(dirname "$0")" && pwd -P)"
repo="$(cd "$packaging/../.." && pwd -P)"
mkdir -p "$2"
output="$(cd "$2" && pwd -P)"
work="$(mktemp -d "${TMPDIR:-/tmp}/claude-gateway-build.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT

node_version=24.22.3
distribution="node-v$node_version-darwin-$arch"
archive="$distribution.tar.gz"
cd "$work"
curl --fail --show-error --location --retry 3 "https://nodejs.org/dist/v$node_version/$archive" --output "$archive"
printf '%s  %s\n' "$sha" "$archive" | shasum -a 256 -c -
tar -xzf "$archive"
export PATH="$work/$distribution/bin:$PATH"
[[ "$(node -p 'process.platform + "/" + process.arch')" == "darwin/$arch" ]]
cd "$repo"
npm ci --ignore-scripts --include=dev --include=optional --no-audit --no-fund
npm run typecheck
npm test

app="$work/bundle/Claude Gateway.app"
resources="$app/Contents/Resources"
runtime="$resources/app"
mkdir -p "$app/Contents/MacOS" "$runtime/node/bin" "$runtime/src"
cp "$work/$distribution/bin/node" "$runtime/node/bin/node"
cp "$work/$distribution/LICENSE" "$runtime/node/LICENSE"
cp package.json package-lock.json "$runtime/"
rsync -a --exclude='*.test.ts' src/ "$runtime/src/"
install -m 0755 "$packaging/launch.command" "$resources/launch.command"
cp "$packaging/Info.plist" "$app/Contents/Info.plist"
version="$(node -p 'require("./package.json").version')"
plutil -replace CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
plutil -replace CFBundleVersion -string "${GITHUB_RUN_NUMBER:-1}" "$app/Contents/Info.plist"
export MACOSX_DEPLOYMENT_TARGET=13.5
xcrun clang -fobjc-arc -framework AppKit "$packaging/launcher.m" -o "$app/Contents/MacOS/ClaudeGateway"
xcrun swiftc -O -target "$cpu-apple-macosx13.5" "$packaging/credential.swift" -o "$resources/gateway-credential"

cd "$runtime"
npm ci --ignore-scripts --omit=dev --include=optional --no-audit --no-fund
native_cli="node_modules/@anthropic-ai/claude-agent-sdk-darwin-$arch/claude"
test -x "$native_cli"
lipo -verify_arch "$cpu" "$native_cli"
lipo -verify_arch "$cpu" "$runtime/node/bin/node"
lipo -verify_arch "$cpu" "$app/Contents/MacOS/ClaudeGateway"
lipo -verify_arch "$cpu" "$resources/gateway-credential"
test -x "$resources/launch.command"
test -f src/mac-launcher.ts
"$runtime/node/bin/node" --check src/mac-launcher.ts
"$runtime/node/bin/node" --input-type=module -e 'import {query} from "@anthropic-ai/claude-agent-sdk"; if (typeof query !== "function") process.exit(1)'
"$native_cli" --version
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - --identifier io.github.jxb412.claude-gateway.credential "$resources/gateway-credential"
codesign --force --sign - "$app"
codesign --verify --strict "$app"

artifact="Claude-Gateway-$version-macOS-$arch"
ditto -c -k --keepParent "$app" "$output/$artifact.zip"
pkgbuild --component "$app" --install-location /Applications \
  --identifier io.github.jxb412.claude-gateway.pkg --version "$version" "$output/$artifact.pkg"
pkgutil --payload-files "$output/$artifact.pkg" > "$work/package-files"
grep -Fq 'Claude Gateway.app/Contents/Resources/app/node/bin/node' "$work/package-files"
grep -Fq 'Claude Gateway.app/Contents/Resources/app/src/mac-launcher.ts' "$work/package-files"
grep -Fq 'Claude Gateway.app/Contents/Resources/gateway-credential' "$work/package-files"
cd "$output"
shasum -a 256 "$artifact.pkg" "$artifact.zip" > SHA256SUMS
