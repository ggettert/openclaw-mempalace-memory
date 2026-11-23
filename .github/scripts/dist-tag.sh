#!/usr/bin/env bash
# Usage: dist-tag.sh <version>
# Prints the registry dist-tag for a version. Stable versions get "latest". Prereleases never do:
# they get their prerelease id (2.0.0-alpha.1 -> alpha, 1.2.0-rc.2 -> rc, 1.0.0-beta -> beta),
# or "next" when the id is not a usable tag name (e.g. 1.0.0-0).
set -euo pipefail
version="${1:?usage: dist-tag.sh <version>}"
core="${version%%+*}" # drop build metadata, which may itself contain "-"
if [[ "$core" != *-* ]]; then
  echo latest
  exit 0
fi
pre="${core#*-}"
pre="${pre%%.*}"
pre="$(printf '%s' "$pre" | tr '[:upper:]' '[:lower:]')"
if [[ "$pre" =~ ^[a-z][a-z0-9-]*$ && "$pre" != latest ]]; then
  echo "$pre"
else
  echo next
fi
