#!/usr/bin/env bash
# Anglesite — Compare template files against a scaffolded site
# Usage: bash update.sh [site-directory]
# Outputs a categorized file list for the update skill to process.
#
# Output format (one line per file, relative to template root):
#   # from=<site-version>
#   # to=<plugin-version>
#   = path/to/file    — identical to template (up to date)
#   M path/to/file    — differs from template (user-customized or outdated)
#   A path/to/file    — exists in template but not in site (new)
#
# Environment:
#   ANGLESITE_PLUGIN_ROOT — override plugin root (default: derived from script path)

if [ -z "${BASH_VERSION-}" ]; then exec bash "$0" "$@"; fi

set -euo pipefail

SITE_DIR="${1:-.}"
PLUGIN_ROOT="${ANGLESITE_PLUGIN_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)}"
TEMPLATE="${PLUGIN_ROOT}/template"

if [[ ! -d "$TEMPLATE" ]]; then
  echo "Error: template directory not found at $TEMPLATE" >&2
  exit 1
fi

if [[ ! -d "$SITE_DIR" ]]; then
  echo "Error: site directory not found at $SITE_DIR" >&2
  exit 1
fi
SITE_DIR="$(cd "$SITE_DIR" && pwd -P)"

# Read versions
SITE_CONFIG="$SITE_DIR/.site-config"
SITE_VERSION="0.0.0"
if [[ -f "$SITE_CONFIG" ]]; then
  VER=$(grep -m1 '^ANGLESITE_VERSION=' "$SITE_CONFIG" 2>/dev/null | cut -d= -f2- || true)
  if [[ -n "${VER:-}" ]]; then
    SITE_VERSION="$VER"
  fi
fi

PLUGIN_VERSION=$(grep -o '"version": "[^"]*"' "$PLUGIN_ROOT/package.json" | head -1 | cut -d'"' -f4)

echo "# from=$SITE_VERSION"
echo "# to=$PLUGIN_VERSION"

# Walk the template and compare. scaffold.sh leaves out the same names.
cd "$TEMPLATE"
find . \
  \( -name node_modules -o -name dist -o -name .astro -o -name .cloudflare -o -name .wrangler \
     -o -name .certs -o -name .DS_Store -o -name .site-config \) -prune \
  -o -type f -print | LC_ALL=C sort | while IFS= read -r file; do
  rel="${file#./}"
  if [[ ! -f "$SITE_DIR/$rel" ]]; then
    echo "A $rel"
  elif cmp -s "$rel" "$SITE_DIR/$rel"; then
    echo "= $rel"
  else
    echo "M $rel"
  fi
done
