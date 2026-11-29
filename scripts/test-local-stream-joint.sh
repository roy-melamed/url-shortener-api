#!/usr/bin/env bash
set -euo pipefail
# The two daemons and all data are owned by this invocation.
owner="$(node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")"
container=''
cleanup() {
  if [[ -n "$container" ]]; then
    actual="$(docker inspect --format '{{index .Config.Labels "url-local-pg"}}' "$container" 2>/dev/null || true)"
    if [[ "$actual" == "$owner" ]]; then docker rm -f "$container" >/dev/null; fi
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
container="$(docker run -d --rm --label "url-local-pg=$owner" \
  --tmpfs /var/lib/postgresql/data:rw,size=256m \
  -e POSTGRES_DB=account_auth_test -e POSTGRES_HOST_AUTH_METHOD=trust \
  -p 127.0.0.1::5432 \
  postgres@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab)"
mapping="$(docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostIp}}:{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$container")"
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]] || { echo 'Unexpected PostgreSQL binding' >&2; exit 1; }
export TEST_ACCOUNT_DATABASE_URL="postgres://postgres@127.0.0.1:${BASH_REMATCH[1]}/account_auth_test"
export TEST_LOCAL_PG_CONTAINER="$container"
export TEST_LOCAL_PG_OWNER="$owner"
export TEST_OWNED_JOINT_PG=1
bash scripts/test-local-redis-fixture.sh
