#!/usr/bin/env bash
# The shell every test workflow uses (defaults.run.shell). Each step then runs with the test safety guard on
# and, on GitHub, with the live services' addresses switched off for the whole machine: any program, any browser.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
if [ "${GITHUB_ACTIONS:-}" = "true" ]; then "$root/scripts/test-safety/block-live-hosts.sh"; fi
export NODE_OPTIONS="--require=$root/scripts/test-safety/guard.cjs${NODE_OPTIONS:+ $NODE_OPTIONS}"
exec bash --noprofile --norc -eo pipefail "$1"
