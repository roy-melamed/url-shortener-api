#!/usr/bin/env bash
set -euo pipefail
for name in ${!TEST_@}; do
  [[ "$name" == TEST_SCHEDULE_COVERAGE ]] || { echo "Refusing inherited fixture input: $name" >&2; exit 1; }
done
/bin/bash scripts/local-fixture-guard.sh
docker_local() { env -i PATH=/usr/bin:/bin HOME=/tmp/opencode /usr/bin/docker --host unix:///run/docker.sock "$@"; }
owner="$(/usr/bin/node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")"
container="url-local-pg-$owner"
cleanup() {
  /bin/bash scripts/local-fixture-guard.sh || { echo 'Cannot verify daemon for cleanup' >&2; return 1; }
  actual="$(docker_local inspect --format '{{index .Config.Labels "url-local-pg"}}' "$container" 2>/dev/null || true)"
  if [[ "$actual" == "$owner" ]]; then docker_local rm -f "$container" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker_local run -d --rm --pull never --name "$container" --label "url-local-pg=$owner" \
  --tmpfs /var/lib/postgresql/data:rw,size=256m -e POSTGRES_DB=account_auth_test \
  -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1::5432 \
  postgres@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab >/dev/null
# A fresh image starts a temporary init server before its final TCP server.
# Observe the owned container's initialization marker and the second readiness
# message; never probe an unverified endpoint or infer readiness from sleep.
ready=0
for _ in {1..100}; do
  logs="$(docker_local logs "$container" 2>&1 || true)"
  if [[ "$logs" == *'PostgreSQL init process complete; ready for start up.'* ]] &&
     [[ "$(grep -c 'database system is ready to accept connections' <<<"$logs")" -ge 2 ]]; then
    ready=1
    break
  fi
  [[ "$(docker_local inspect --format '{{.State.Running}}' "$container" 2>/dev/null || true)" == true ]] || break
  sleep 0.1
done
[[ "$ready" == 1 ]] || { echo 'Owned PostgreSQL did not finish initialization' >&2; exit 1; }
id="$(docker_local inspect --format '{{.Id}}' "$container")"
mapping="$(docker_local inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostIp}}:{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$container")"
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]] || { echo 'Unexpected PostgreSQL binding' >&2; exit 1; }
clean=(env -i PATH=/usr/bin:/bin HOME=/tmp/opencode TMPDIR=/tmp/opencode
  TEST_SCHEDULE_PG_ID="$id" TEST_SCHEDULE_PG_OWNER="$owner"
  TEST_ACCOUNT_DATABASE_URL="postgres://postgres@127.0.0.1:${BASH_REMATCH[1]}/account_auth_test")
if [[ "${TEST_SCHEDULE_COVERAGE:-0}" == 1 ]]; then
  "${clean[@]}" /usr/bin/npm run test:coverage
else
  "${clean[@]}" /usr/bin/npx vitest run tests/integration/local-maintenance-scheduled.test.ts
fi
