#!/usr/bin/env bash
# Preview/staging Workers must never keep a Google Places key unless it is the separate staging key.
# Called by preview deploys when GOOGLE_PLACES_API_KEY_STAGING is not set.
#
#   scripts/ensure-no-preview-google-key.sh <wrangler flags…>   e.g.  -c wrangler.bespoke-preview.toml
#
# Removes GOOGLE_PLACES_API_KEY from the Worker, then reads the Worker's secret list back and
# FAILS the job if the key is still there or the list cannot be read. Never silently passes.
# (15–18 Dec 2026: a staging Worker holding the live key ran up live Google charges.)
set -euo pipefail

NAME="GOOGLE_PLACES_API_KEY"

# "Not found" is the normal case once removed, so the delete's own exit code is not trusted;
# the read-back below is the check.
echo y | npx wrangler secret delete "$NAME" "$@" >/dev/null 2>&1 || true

if ! LIST="$(npx wrangler secret list "$@" 2>/dev/null)"; then
  echo "::error::Could not read this preview Worker's secrets to confirm $NAME is gone. Failing safe."
  exit 1
fi

if ! printf '%s' "$LIST" | node -e '
  let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
    const start = raw.indexOf("[");
    if (start < 0) process.exit(2);
    const names = JSON.parse(raw.slice(start)).map((s) => s && s.name);
    process.exit(names.includes(process.argv[1]) ? 1 : 0);
  });' "$NAME"; then
  echo "::error::$NAME is still set on this preview Worker (or its secret list was unreadable). Failing safe."
  exit 1
fi

echo "verified: no $NAME on this preview Worker"
