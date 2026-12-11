#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")" && pwd)"
export PATH="$root/runtime/bin:$PATH"

if [[ $# -eq 0 ]]; then
  printf 'Projectnaam [my-tetra-app]: '
  read -r name
  name="${name:-my-tetra-app}"
  if [[ ! "$name" =~ ^[a-z][a-z0-9-]*$ ]]; then
    printf 'Gebruik kleine letters, cijfers en streepjes voor de projectnaam.\n' >&2
    exit 1
  fi

  printf 'Projectmap [%s/Projects/%s]: ' "$HOME" "$name"
  read -r project
  project="${project:-$HOME/Projects/$name}"
  if [[ -f "$project/package.json" && -f "$project/CLAUDE.md" && -f "$project/AGENTS.md" ]]; then
    printf 'Tetra-projectmap gevonden. Installatie hervatten? [j/N] '
    read -r resume
    case "$resume" in
      j|J|ja|Ja|y|Y|yes|Yes) set -- --resume "$project" ;;
      *) exit 0 ;;
    esac
  else
    set -- "$project"
  fi
fi

exec "$root/runtime/bin/node" "$root/installer/bin/create-tetra.js" "$@"
