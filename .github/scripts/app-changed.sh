#!/usr/bin/env bash
# Decide whether a commit changes the web app that would be deployed.
#
# Usage: app-changed.sh <base-commit>     (run from the repo root, after `npm run build`)
#
# Builds the base commit in a temporary worktree and compares its output with
# the current build. Changes to docs, tests, CI, comments or anything else that
# leaves the built site byte-for-byte identical count as "no change".
# Prints "true" or "false"; anything that can't be compared counts as "true".
set -uo pipefail

base="${1:-}"

fingerprint() {
  (
    cd "$1" || exit 1
    {
      find dist -type f -print0 | sort -z | xargs -0 sha256sum
      # The staging Worker's settings are part of what gets deployed.
      sha256sum wrangler.staging.jsonc
    } 2>&1 | sha256sum | cut -d' ' -f1
  )
}

changed=true
if [ -n "$base" ] && git cat-file -e "$base^{commit}" 2>/dev/null; then
  work="$(mktemp -d)"
  if git worktree add --quiet --detach "$work/base" "$base" >&2 &&
    (cd "$work/base" && npm ci --silent >&2 && npm run build >&2); then
    if [ "$(fingerprint .)" = "$(fingerprint "$work/base")" ]; then
      changed=false
    fi
  fi
  git worktree remove --force "$work/base" >&2 2>/dev/null || true
  rm -rf "$work"
fi

echo "$changed"
