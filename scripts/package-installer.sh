#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
output="${1:?Geef een uitvoermap voor de installer.}"
[[ "$(node -p "process.versions.node.split('.')[0]")" == 24 ]] || {
  printf 'Bouw het installatiepakket met Node 24.\n' >&2
  exit 1
}
platform="$(node -p 'process.platform')"
architecture="$(node -p 'process.arch')"
[[ "$platform" == darwin || "$platform" == linux ]] || exit 1
[[ "$architecture" == x64 || "$architecture" == arm64 ]] || exit 1

distribution="Install-Tetra-$platform-$architecture"
bundle="$output/$distribution"
mkdir -p "$output"
mkdir "$bundle"
mkdir -p "$bundle/runtime/bin" "$bundle/runtime/lib" "$bundle/installer"
node_binary="$(node -p 'process.execPath')"
npm_directory="$(npm root --global)/npm"
[[ -f "$npm_directory/bin/npm-cli.js" ]] || {
  printf 'Kan de npm-installatie bij deze Node-runtime niet vinden.\n' >&2
  exit 1
}

cp "$node_binary" "$bundle/runtime/bin/node"
cp "$(dirname "$node_binary")/../LICENSE" "$bundle/runtime/LICENSE.node"
cp -R "$npm_directory" "$bundle/runtime/lib/npm"
ln -s ../lib/npm/bin/npm-cli.js "$bundle/runtime/bin/npm"
ln -s ../lib/npm/bin/npx-cli.js "$bundle/runtime/bin/npx"
cp -R "$root/bin" "$root/src" "$root/package.json" "$root/LICENSE" "$bundle/installer/"
cp "$root/scripts/Install Tetra.command" "$bundle/Install Tetra.command"
chmod +x "$bundle/Install Tetra.command"

(
  cd "$output"
  tar -czf "$distribution.tar.gz" "$distribution"
)
printf '%s\n' "$output/$distribution.tar.gz"
