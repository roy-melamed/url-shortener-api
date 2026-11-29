#!/usr/bin/env bash
set -euo pipefail
# The two daemons and all data are owned by this invocation.
for name in ${!TEST_@}; do
  [[ "$name" == TEST_JOINT_COVERAGE ]] || { echo "Refusing inherited fixture input: $name" >&2; exit 1; }
done
/bin/bash scripts/local-fixture-guard.sh
local_docker() { env -i PATH=/usr/bin:/bin HOME=/tmp/opencode /usr/bin/docker --host unix:///run/docker.sock "$@"; }
owner="$(/usr/bin/node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")"
container="url-local-pg-$owner"
cleanup() {
  /bin/bash scripts/local-fixture-guard.sh || { echo 'Cannot verify daemon for PG cleanup' >&2; return 1; }
  actual="$(local_docker inspect --format '{{index .Config.Labels "url-local-pg"}}' "$container" 2>/dev/null || true)"
  if [[ "$actual" == "$owner" ]]; then local_docker rm -f "$container" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
local_docker run -d --rm --pull never --name "$container" --label "url-local-pg=$owner" \
  --tmpfs /var/lib/postgresql/data:rw,size=256m \
  -e POSTGRES_DB=account_auth_test -e POSTGRES_HOST_AUTH_METHOD=trust \
  -p 127.0.0.1::5432 \
  postgres@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab >/dev/null
container_id="$(local_docker inspect --format '{{.Id}}' "$container")"
mapping="$(local_docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostIp}}:{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$container")"
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]] || { echo 'Unexpected PostgreSQL binding' >&2; exit 1; }
export TEST_ACCOUNT_DATABASE_URL="postgres://postgres@127.0.0.1:${BASH_REMATCH[1]}/account_auth_test"
export TEST_LOCAL_PG_CONTAINER="$container_id"
export TEST_LOCAL_PG_OWNER="$owner"
export TEST_OWNED_JOINT_PG=1
env -i PATH=/usr/bin:/bin HOME=/tmp/opencode TMPDIR=/tmp/opencode \
  TEST_ACCOUNT_DATABASE_URL="$TEST_ACCOUNT_DATABASE_URL" TEST_LOCAL_PG_CONTAINER="$container_id" \
  TEST_LOCAL_PG_OWNER="$owner" TEST_OWNED_JOINT_PG=1 TEST_JOINT_COVERAGE="${TEST_JOINT_COVERAGE:-0}" \
  /bin/bash scripts/test-local-redis-fixture.sh
