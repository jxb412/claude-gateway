#!/bin/bash
set -eu
resources="$(cd "$(dirname "$0")" && pwd -P)"
export PATH="$resources/app/node/bin:$PATH"
cd "$HOME"
exec "$resources/app/node/bin/node" "$resources/app/src/mac-launcher.ts"
