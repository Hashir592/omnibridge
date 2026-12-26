#!/usr/bin/env bash
# Removes every db-main backup made before a moment (T-1904, ADR-120 5). Only for when Amazon asks
# for all Ads data to go within 72 hours: docs/ops/runbooks/amazon-ads.md, section 6. From the repo
# root:
#   infra/backup/forget-main-before.sh <time>        only lists what would go
#   infra/backup/forget-main-before.sh <time> --go   removes it, which cannot be undone
# <time>: when the live data was seen to be gone, in UTC, as 2027-03-01T14:05:00Z.
#
# It does nothing unless a backup made after that time is there, and only after reading all of its
# newest one back through pg_restore. The deletion journal and the db-pii repository are never
# touched. Production runs it only from the protected GitHub Actions `backup-admin` environment (M22),
# as retention.sh: the server's own keys cannot delete.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TIME="${1:-}"
MODE="${2:-}"
if [[ $# -lt 1 || $# -gt 2 || (-n "$MODE" && "$MODE" != --go) ]]; then
  echo "usage: infra/backup/forget-main-before.sh <time, as 2027-03-01T14:05:00Z> [--go]" >&2
  exit 2
fi

snapshots="$(restic_run main snapshots --json --tag db-main --tag db-main-6h)"
split="$(printf '%s' "$snapshots" | node "$(host_path "$REPO_ROOT/infra/backup/snapshots-before.mjs")" "$TIME")"

old=()
kept=()
while read -r what id at; do
  if [[ "$what" == old ]]; then old+=("$id"); else kept+=("$id"); fi
  echo "$what  ${id:0:8}  $at"
done <<<"$split"

# The newest is the last one. Every byte is read and compared with its hash, and pg_restore reads the
# dump to its end: a dump that was cut off has good hashes too (S5-20261226-02).
fresh="${kept[-1]}"
if ! restic_run main dump --quiet "$fresh" /db-main.dump | dump_is_whole; then
  echo "forget-main-before: the newest backup (${fresh:0:8}) cannot be restored; nothing removed" >&2
  exit 1
fi
echo "forget-main-before: the newest backup (${fresh:0:8}) can be restored to its end"

if [[ "$MODE" != --go ]]; then
  echo "forget-main-before: nothing removed. With --go the ${#old[@]} marked old go for good."
  exit 0
fi
if [[ ${#old[@]} -gt 0 ]]; then restic_run main forget --quiet "${old[@]}"; fi
# What they held leaves the packs now, not only the index. Also when none was left to forget: the run
# before this one may have stopped here.
restic_run main prune --quiet --max-unused 0
restic_run main check --quiet
echo "forget-main-before: removed ${#old[@]} backup(s) from before $TIME; ${#kept[@]} left"
echo "forget-main-before: done, no backup from before $TIME is left and its data is out of the repository"
