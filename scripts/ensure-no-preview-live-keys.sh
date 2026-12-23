#!/usr/bin/env bash
# A preview Worker must never hold a key that can charge, refund, email, message or publish.
#   scripts/ensure-no-preview-live-keys.sh <wrangler flags…>     e.g.  --env preview
# Removes them, reads the Worker's secret list back, and FAILS if one is still there or the list can't be read.
set -euo pipefail
PATTERN='^(SUMUP_|STRIPE_|RESEND_|WEB3FORMS_|D360_|WHATSAPP_|GOOGLE_ADS_|GOOGLE_CALENDAR_|SOCIAL_|VOICE_)'
names() {
  npx wrangler secret list "$@" 2>/dev/null | node -e '
    let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
      const start = raw.indexOf("[");
      if (start < 0) process.exit(2);
      for (const s of JSON.parse(raw.slice(start))) if (new RegExp(process.argv[1]).test(s.name)) console.log(s.name);
    });' "$PATTERN"
}
unreadable() { echo "::error::Could not read this preview Worker's secrets. Failing safe."; exit 1; }
found="$(names "$@")" || unreadable
for name in $found; do echo y | npx wrangler secret delete "$name" "$@" >/dev/null 2>&1 || true; done
left="$(names "$@")" || unreadable
if [ -n "$left" ]; then echo "::error::Still set on this preview Worker: $(echo $left)"; exit 1; fi
echo "verified: this preview Worker holds no payment, email, messaging or publishing key"
