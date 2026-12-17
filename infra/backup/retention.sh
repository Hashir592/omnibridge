#!/usr/bin/env bash
# Retention (T-0405, ADR-016, P-010, P-013). Production runs this only from the protected GitHub
# Actions `backup-admin` environment (M22): the server's own keys cannot delete. Locally it
# keeps the drill repositories the same shape.
#   main db-main:    14 daily, so data of an Amazon account deleted on day 10 is in no copy from
#                    the daily run after day 24 on (AMZ-13)
#   main db-main-6h: the 6-hourly dumps of the last 48 hours
#   main journal:    31 daily (IDs and MACs, no values; it must outlive every main and PII
#                    snapshot it may be applied to)
#   pii  db-pii:     3 daily, so with the live copy gone at day 25 no copy survives day 30 (DEL-2)
# Both databases also have an absolute limit (A-004, ADR-069): a snapshot older than its days by
# its own time is forgotten whatever the count. --keep-daily counts days that have snapshots, so
# after a gap in nightly runs it would keep old copies.
# --max-unused 0: what a forgotten snapshot held leaves the packs now, not only the index.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

# forget_older <main|pii> <tag> <days>
# A failed listing or filter stops the run (set -e; the filter exits 2 on bad input).
forget_older() {
  local which="$1" tag="$2" days="$3" snapshots expired ids
  snapshots="$(restic_run "$which" snapshots --json --tag "$tag")"
  expired="$(printf '%s' "$snapshots" | node "$(host_path "$REPO_ROOT/infra/backup/expired-snapshots.mjs")" "$days")"
  [[ -n "$expired" ]] || return 0
  mapfile -t ids <<<"$expired"
  restic_run "$which" forget --quiet "${ids[@]}"
  echo "retention: forgot ${#ids[@]} $tag snapshot(s) older than $days days"
}

# db-pii first: its limit is the strict one (DEL-2), and only the nightly run writes there, while
# main is often locked by the journal and the 6-hourly dump.
forget_older pii db-pii 3
restic_run pii forget --quiet --tag db-pii --group-by tags --keep-daily 3
restic_run pii prune --quiet --max-unused 0

forget_older main db-main 14
restic_run main forget --quiet --tag db-main --group-by tags --keep-daily 14
forget_older main db-main-6h 2
restic_run main forget --quiet --tag journal --group-by tags --keep-daily 31
restic_run main prune --quiet --max-unused 0

restic_run main check --quiet
restic_run pii check --quiet
echo "retention: done"
