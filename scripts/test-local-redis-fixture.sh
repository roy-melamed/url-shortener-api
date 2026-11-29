#!/usr/bin/env bash
set -euo pipefail
# Own exactly one disposable, loopback-published container; never inspect or
# clean up ambient endpoints. No persistent volume or Redis disk persistence.
token="$(node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")"
container=''
cleanup() {
  if [[ -n "$container" ]]; then
    owner="$(docker inspect --format '{{index .Config.Labels "url-local-fixture"}}' "$container" 2>/dev/null || true)"
    if [[ "$owner" == "$token" ]]; then docker rm -f "$container" >/dev/null; fi
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
container="$(docker run -d --rm --label "url-local-fixture=$token" \
  -p 127.0.0.1::6379 \
  --tmpfs /data:rw,noexec,nosuid,size=8m \
  redis@sha256:02419de7eddf55aa5bcf49efb74e88fa8d931b4d77c07eff8a6b2144472b6952 \
  redis-server --save '' --appendonly no --maxmemory 64mb --maxmemory-policy noeviction)"
mapping="$(docker inspect --format '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostIp}}:{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}' "$container")"
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]] || { echo 'Unexpected Redis binding' >&2; exit 1; }
export TEST_LOCAL_REDIS_PORT="${BASH_REMATCH[1]}"
export TEST_LOCAL_REDIS_CONTAINER="$container"
export TEST_LOCAL_REDIS_OWNER="$token"
npx vitest run tests/integration/local-redis-producer.test.ts
