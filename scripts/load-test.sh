#!/usr/bin/env bash
# The load test (T-2101, PRD 9.1 CAP-2 to CAP-8, ADR-116). One command: it checks the stack, seeds
# made-up workspaces, runs k6 beside the stack, judges the result and takes its data away again.
# Runbook: docs/ops/runbooks/load-test.md. Run from Git Bash on Windows or any POSIX shell.
#
# Usage: scripts/load-test.sh [--full] [--keep] [--server]
#        scripts/load-test.sh --cleanup [--server]
#   (none)     a small run that proves the scripts, on a stack of its own (project omnibridge-load)
#   --full     the design size: 100 workspaces, 1,000 accounts, 200,000 listings, 500 users
#   --keep     leave the made-up data (the sessions always go); the next run removes it
#   --server   the running stack of this machine: the empty server, before any real data
#   --cleanup  only remove what earlier runs left
# LOAD_<NAME> sets one number of tests/load/profile.ts, for example LOAD_SECONDS=300.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
# shellcheck source=lib/images.sh
source scripts/lib/images.sh

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; }

size=small keep=0 server=0 only_cleanup=0
for option in "$@"; do
  case "$option" in
    --full) size=full ;;
    --keep) keep=1 ;;
    --server) server=1 ;;
    --cleanup) only_cleanup=1 ;;
    --help | -h) usage && exit 0 ;;
    *) usage >&2 && exit 2 ;;
  esac
done

# Only from inside: web answers on this network, which has no way out to the internet.
target='http://web:8080'
work="$root/.verify/load" # git-ignored
if ((server)); then
  project=omnibridge network=ob_mocks
else
  project=omnibridge-load network=load_mocks
fi
# Only for the stack of its own: nothing here starts, stops or removes the server's.
compose=(docker compose -p omnibridge-load -f infra/compose/compose.yaml
  -f infra/compose/compose.dev.yaml -f tests/load/compose.load.yaml)
began=$(date +%s)

step() { printf '%4ss  %s\n' "$(($(date +%s) - began))" "$*"; }
die() {
  echo "load test: $*" >&2
  exit 1
}
helper() { node tests/load/cli.ts "$@"; }

# The running container of one service of this project, or nothing.
container() {
  docker ps -q --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" | head -n 1
}
# One setting of a container, and never the whole list: other settings are nobody's business here.
setting() {
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" | sed -n "s/^$2=//p"
}
# psql inside the database container, as its superuser over the local socket: no password.
sql_main() {
  MSYS_NO_PATHCONV=1 docker exec -i "$db_main" \
    psql -X -q -v ON_ERROR_STOP=1 -U postgres -d omnibridge "$@"
}
sql_pii() {
  MSYS_NO_PATHCONV=1 docker exec -i "$db_pii" \
    psql -X -q -v ON_ERROR_STOP=1 -U postgres -d omnibridge_pii "$@"
}

db_main='' db_pii='' web='' worker='' vault='' mocks=''
started_stack=0 touched=0 worker_stopped=0

find_containers() {
  db_main=$(container db-main) db_pii=$(container db-pii)
  web=$(container web) worker=$(container worker)
  vault=$(container pii-vault) mocks=$(container provider-mocks)
}

wait_healthy() {
  local deadline=$(($(date +%s) + 180))
  until [[ "$(docker inspect -f '{{.State.Health.Status}}' "$1")" == healthy ]]; do
    (($(date +%s) < deadline)) || return 1
    sleep 2
  done
}

# Only what the test needs. One image at a time: all at once took more memory than Docker has on a
# small machine, and it stopped answering.
start_stack() {
  bash scripts/dev-secrets.sh || return 1
  local one
  for one in provider-mocks pii-vault worker web; do
    "${compose[@]}" build "$one" || return 1
  done
  "${compose[@]}" up -d --wait --wait-timeout 600 web worker provider-mocks
}

# Removes the rows and label files of the load test's own ids. The worker rests meanwhile, so no
# job of a workspace that is going away writes a row after it.
remove_data() {
  worker_stopped=1
  docker stop -t 60 "$worker" >/dev/null || return 1
  sql_main <tests/load/sql/cleanup-main.sql >/dev/null || return 1
  sql_pii <tests/load/sql/cleanup-vault.sql >/dev/null || return 1
  MSYS_NO_PATHCONV=1 docker exec "$vault" find /data/labels -mindepth 1 -maxdepth 2 -type d \
    -name '10ad7e57-0000-4000-8000-*' -prune -exec rm -r {} + || return 1
  docker start "$worker" >/dev/null || return 1
  worker_stopped=0
  wait_healthy "$worker"
}

finish() {
  local code=$?
  trap - EXIT INT TERM
  set +e
  # These open sessions: never left behind, whatever happened.
  rm -f "${work:?}/users.json" "${work:?}/sessions.sql"
  if ((touched)); then
    if ((keep)); then
      sql_main -c "DELETE FROM app.sessions WHERE user_id
        BETWEEN '10ad7e57-0000-4000-9000-000000000000' AND '10ad7e57-0000-4000-9000-ffffffffffff'" \
        </dev/null >/dev/null || code=1
      step 'made-up data kept (--keep); its sessions are gone'
    else
      step 'removing the made-up data'
      remove_data || {
        echo 'load test: the clean-up failed; run scripts/load-test.sh --cleanup' >&2
        code=1
      }
    fi
  fi
  if ((worker_stopped)); then docker start "$worker" >/dev/null || code=1; fi
  if ((started_stack)); then
    if ((keep)); then
      step 'stopping the stack of the load test'
      "${compose[@]}" stop >/dev/null 2>&1 || code=1
    else
      step 'removing the stack of the load test'
      "${compose[@]}" down -v >/dev/null 2>&1 || code=1
    fi
  fi
  if ((code == 0)); then step 'load test: done'; else step 'load test: FAILED'; fi
  exit "$code"
}

command -v node >/dev/null || die 'needs Node 24'
docker info >/dev/null 2>&1 || die 'Docker is not running'
sizes=$(helper sizes "$size") # also refuses a wrong LOAD_ number before anything starts
mkdir -p "$work"
chmod 700 "$work"

# ---- The stack ----------------------------------------------------------------------------------
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ((server)); then
  find_containers
else
  started_stack=1
  # All that is left of an earlier run is in its own volumes.
  if ((only_cleanup)); then keep=0 && exit 0; fi
  step 'starting a stack of its own (the first build takes a while)'
  start_stack >"$work/stack.log" 2>&1 || {
    tail -n 30 "$work/stack.log" >&2
    die 'the stack did not start'
  }
  find_containers
fi
for name in db_main db_pii web worker vault mocks; do
  [[ -n "${!name}" ]] || die "the stack has no running $name"
done

step 'checking that this stack may be loaded'
for one in "$web" "$worker"; do
  helper guard "$target" "$(setting "$one" PROVIDER_MODE)" "$(setting "$one" PROVIDER_MOCKS_URL)"
done
[[ "$(docker network inspect -f '{{.Internal}}' "$network")" == true ]] ||
  die "refused, the network $network can reach the internet"
read -r own seed other real < <(sql_main -At -F ' ' <tests/load/sql/stack.sql) ||
  die 'could not read what the database holds'
helper stack "$own" "$seed" "$other" "$real" "$server"

if ((only_cleanup)); then
  touched=1 keep=0
  exit 0
fi
if ((own > 0)); then
  step 'removing what an earlier run left'
  remove_data || die 'the clean-up of an earlier run failed'
fi

# ---- The data -----------------------------------------------------------------------------------
vars=()
declare -A number=()
while IFS='=' read -r name value; do
  vars+=(-v "$name=$value")
  number[$name]=$value
done <<<"$sizes"
workspaces=${number[workspaces]}

touched=1
for ((w = 1; w <= workspaces; w++)); do
  if ((w == 1 || w % 10 == 0 || w == workspaces)); then
    step "seeding workspace $w of $workspaces"
  fi
  if ((w == 1)); then
    own_size=(-v expenses=2000 -v notifications=2000)
  else
    own_size=(-v "skus=${number[other_skus]}" -v "orders=${number[other_orders]}"
      -v expenses=200 -v notifications=100)
  fi
  sql_main "${vars[@]}" "${own_size[@]}" -v "w=$w" <tests/load/sql/seed-workspace.sql >/dev/null
done
sql_main "${vars[@]}" <tests/load/sql/seed-users.sql
step 'checking every foreign key of the made-up rows'
sql_main -c 'VACUUM ANALYZE' </dev/null
sql_main <tests/load/sql/check-seed.sql

# Evri needs client credentials before an account can be connected. The mocks take any.
if [[ "$(sql_main -At -c "SELECT count(*) FROM app.app_secrets WHERE slot = 'current'
  AND name IN ('evri.client_id', 'evri.client_secret')" </dev/null)" != 2 ]]; then
  MSYS_NO_PATHCONV=1 docker exec -i "$web" node --input-type=module - \
    <tests/load/seal-app-secrets.mjs | sql_main
fi

# Last, so no session is half an hour old before it is used.
origin=$(setting "$web" APP_ORIGINS)
(umask 077 && helper prepare "$size" "$(docker_src "$work")" "${origin%%,*}" >"$work/sessions.sql")
sql_main <"$work/sessions.sql"
rm -f "${work:?}/sessions.sql"
sql_main -At "${vars[@]}" <tests/load/sql/context.sql >"$work/seeded.json"

# ---- The load -----------------------------------------------------------------------------------
step "k6: $size run, $((number[seconds] / 60)) minutes and the setup"
k6_limits=(--memory 384m --cpus 1)
if [[ "$size" == full ]]; then k6_limits=(--memory 2g --cpus 2); fi
code=0
# maxRedirects is 0 in load.ts, and this network has no way out: a request cannot leave the stack.
docker_run --rm --network "$network" "${k6_limits[@]}" --pids-limit 256 --read-only \
  --cap-drop ALL --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" \
  --label com.omnibridge.kind=load-test --tmpfs /tmp:rw,size=16m -e HOME=/tmp \
  -v "$(docker_src tests/load):/load:ro" -v "$(docker_src "$work"):/data:ro" \
  -e "LOAD_TARGET=$target" -e K6_NO_USAGE_REPORT=true \
  "$K6_IMAGE" run --quiet /load/load.ts >"$work/k6.log" 2>"$work/k6.err" || code=$?
# 99: a threshold was crossed, which the result below names. Anything else is a broken run.
if ((code != 0 && code != 99)); then
  tail -n 20 "$work/k6.err" >&2
  die "k6 stopped with code $code"
fi

# CAP-5: a push may take 2 minutes, so the last sales get that long.
step 'waiting for the last stock pushes'
deadline=$(($(date +%s) + 130))
while (($(date +%s) < deadline)); do
  waiting=$(sql_main -At <tests/load/sql/waiting.sql)
  if [[ "$waiting" == 0 ]]; then break; fi
  sleep 5
done
sql_main -At -v seconds=120 <tests/load/sql/checks.sql >"$work/facts.json"

step 'result'
# What the label scenario had to say, if anything: status codes and counts only.
grep -o 'labels: [^"]*' "$work/k6.err" >&2 || true
helper judge "$size" "$(docker_src "$work")"
