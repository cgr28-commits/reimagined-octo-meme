#!/usr/bin/env bash
# GitHub's throwaway test machines only: points every live service at nowhere. Fails the job if it can't.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = "true" ] || { echo "Only for GitHub's test machines."; exit 2; }
grep -q "# matni-test-safety" /etc/hosts && exit 0
cd "$(dirname "${BASH_SOURCE[0]}")"
mapfile -t hosts < <(sed -n '/"hosts": \[/,/\]/p;/"liveReadOnly"/q' live-systems.json | grep -oE '"[a-z0-9.-]+\.[a-z]+"' | tr -d '"')
[ "${#hosts[@]}" -ge 20 ] || { echo "::error::Live service list could not be read"; exit 1; }
as_root=(sudo); [ "$(id -u)" != 0 ] || as_root=(env) # a container runs as root and may have no sudo
{ echo "# matni-test-safety"; for h in "${hosts[@]}"; do echo "0.0.0.0 $h"; echo ":: $h"; done; } | "${as_root[@]}" tee -a /etc/hosts >/dev/null
[ "$(getent ahostsv4 "${hosts[0]}" | awk 'NR==1{print $1}')" = "0.0.0.0" ] || { echo "::error::Live services are still reachable from this test machine"; exit 1; }
echo "Test safety: ${#hosts[@]} live services switched off for this machine."
