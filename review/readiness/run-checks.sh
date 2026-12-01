#!/usr/bin/env bash
# Run every check:* script in the given tree; record exit code per check (review only).
set -u
TREE="$1"; OUT="$2"; mkdir -p "$OUT"
cd "$TREE"
node -e 'const s=require("./package.json").scripts;for(const k of Object.keys(s))if(k.startsWith("check:"))console.log(k)' > "$OUT/list.txt"
: > "$OUT/results.tsv"
while read -r c; do
  start=$(date +%s)
  timeout 300 npm run -s "$c" > "$OUT/${c//:/_}.log" 2>&1 < /dev/null; code=$?
  printf '%s\t%s\t%ss\n' "$c" "$code" "$(( $(date +%s) - start ))" >> "$OUT/results.tsv"
done < "$OUT/list.txt"
echo "done: $(wc -l < "$OUT/results.tsv") checks, $(awk -F'\t' '$2!=0' "$OUT/results.tsv" | wc -l) non-zero"
