#!/usr/bin/env bash
# Anglesite — Scaffold a new project from the plugin template
# Usage: bash scaffold.sh [destination] [--yes] [--dry-run] [--force]
# Copies template/ to the destination directory (default: current directory).
# Safe to rerun: files that exist are left alone unless --force is given.
#
# Needs only bash (3.2, the version macOS ships, or newer) and the standard
# file tools, so it also runs in cloud workspaces that have no zsh or rsync.

if [ -z "${BASH_VERSION-}" ]; then exec bash "$0" "$@"; fi

set -euo pipefail

DEST="."
YES=false
DRY_RUN=false
FORCE=false

usage() {
  cat <<EOF
Usage: $0 [destination]
Options:
  -y, --yes       Do not prompt before scaffolding
  -n, --dry-run   Show what would be copied
  -f, --force     Overwrite existing files
  -h, --help      Show this help
EOF
}

# Simple args: last non-flag arg is destination
while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes) YES=true; shift ;;
    -n|--dry-run|--dryrun) DRY_RUN=true; shift ;;
    -f|--force) FORCE=true; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    *)
      if [[ "$DEST" == "." ]]; then
        DEST="$1"
        shift
      else
        echo "Unknown argument: $1" >&2
        usage
        exit 1
      fi
      ;;
  esac
done

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TEMPLATE="${PLUGIN_ROOT}/template"

if [[ ! -d "$TEMPLATE" ]]; then
  echo "Error: template directory not found at $TEMPLATE" >&2
  exit 1
fi

if $DRY_RUN; then
  echo "DRY RUN: copying \"$TEMPLATE/\" to \"$DEST/\""
fi

if ! $YES && ! $DRY_RUN; then
  echo "About to scaffold Anglesite into: $DEST"
  read -r -p "Proceed? (y/N): " REPLY || true
  if [[ "$REPLY" != [yY] && "$REPLY" != [yY][eE][sS] ]]; then
    echo "Aborted by user." >&2
    exit 1
  fi
fi

# Clear stale build caches from any previous Astro project
if ! $DRY_RUN; then
  mkdir -p "$DEST"
  DEST="$(cd "$DEST" && pwd -P)"
  for cache in "$DEST/node_modules/.astro" "$DEST/node_modules/.vite" "$DEST/.astro"; do
    if [[ -d "$cache" ]]; then
      rm -rf "$cache"
      echo "Cleared stale cache: $cache"
    fi
  done
fi

# Copy the template. The excluded names are build output, caches, installed
# packages, and the site's own settings; update.sh skips the same ones.
while IFS= read -r -d '' file; do
  rel="${file#./}"
  if [[ -e "$DEST/$rel" ]] && ! $FORCE; then
    continue
  fi
  if $DRY_RUN; then
    echo "  $rel"
  else
    mkdir -p "$(dirname "$DEST/$rel")"
    cp -p "$TEMPLATE/$rel" "$DEST/$rel"
  fi
done < <(cd "$TEMPLATE" && find . \
  \( -name node_modules -o -name dist -o -name .astro -o -name .cloudflare -o -name .wrangler \
     -o -name .certs -o -name .DS_Store -o -name .site-config \) -prune \
  -o -type f -print0)

## Ensure required .gitignore entries exist
# When scaffolding into an existing project (e.g. SSG conversion), the
# project's own .gitignore is kept. Append any Astro build
# artifact entries that are missing so they don't get committed.
if ! $DRY_RUN; then
  GITIGNORE="$DEST/.gitignore"
  if [[ -f "$GITIGNORE" ]]; then
    REQUIRED_ENTRIES=(dist .astro .cloudflare .wrangler .certs)
    for entry in "${REQUIRED_ENTRIES[@]}"; do
      if ! grep -qE "^${entry}/?$" "$GITIGNORE"; then
        printf '\n%s' "$entry" >> "$GITIGNORE"
      fi
    done
  fi
fi

## Stamp ANGLESITE_VERSION into .site-config
# This lets the update skill know which template version was scaffolded.
if ! $DRY_RUN; then
  SITE_CONFIG="$DEST/.site-config"
  PLUGIN_VERSION=$(grep -o '"version": "[^"]*"' "$PLUGIN_ROOT/package.json" | head -1 | cut -d'"' -f4)
  if [[ -f "$SITE_CONFIG" ]]; then
    if grep -q '^ANGLESITE_VERSION=' "$SITE_CONFIG"; then
      # Replace existing version line (cross-platform: rewrite via temp file)
      TMP_CONFIG=$(mktemp)
      while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ "$line" == ANGLESITE_VERSION=* ]]; then
          printf 'ANGLESITE_VERSION=%s\n' "$PLUGIN_VERSION"
        else
          printf '%s\n' "$line"
        fi
      done < "$SITE_CONFIG" > "$TMP_CONFIG"
      mv "$TMP_CONFIG" "$SITE_CONFIG"
    else
      printf '\nANGLESITE_VERSION=%s\n' "$PLUGIN_VERSION" >> "$SITE_CONFIG"
    fi
  else
    printf 'ANGLESITE_VERSION=%s\n' "$PLUGIN_VERSION" > "$SITE_CONFIG"
  fi
fi

if $DRY_RUN; then
  echo "Dry-run complete. No files were changed."
else
  echo "Scaffolded Anglesite project to $DEST"
  echo "Next steps:"
  echo "  cd $DEST"
  echo "  (review .site-config, then) npm install"
fi
