#!/usr/bin/env bash
# The 6-hourly db-main dump (P-013, SEC-11), kept 48 hours by retention.sh. From the repo root:
#   infra/backup/main-6h.sh
# Tag db-main-6h, apart from the nightly db-main, so each has its own limit. db-pii is not dumped
# here: orders placed since the nightly dump are read again from the channel (restore runbook).
# M22 runs it every 6 hours with a host timer.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

restic_init main
database_backup db-main omnibridge main db-main-6h
