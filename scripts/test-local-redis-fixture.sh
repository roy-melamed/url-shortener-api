#!/usr/bin/env bash
set -euo pipefail
# Own exactly one disposable, loopback-bound container; never inspect or
# clean up ambient endpoints. No persistent volume or Redis disk persistence.
token="$(node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")"
port="$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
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
  --network host \
  --tmpfs /data:rw,noexec,nosuid,size=8m \
  redis@sha256:02419de7eddf55aa5bcf49efb74e88fa8d931b4d77c07eff8a6b2144472b6952 \
  redis-server --bind 127.0.0.1 --port "$port" --save '' --appendonly no --maxmemory 64mb --maxmemory-policy noeviction)"
# Inspect only this owned process. If the chosen ephemeral port raced, Redis
# exits instead of this fixture connecting to a pre-existing listener.
ready=0
for _ in {1..50}; do
  if docker logs "$container" 2>&1 | grep -q 'Ready to accept connections'; then ready=1; break; fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null || true)" != true ]]; then break; fi
  sleep 0.05
done
[[ "$ready" == 1 ]] || { echo 'Owned Redis failed to bind loopback' >&2; exit 1; }
export TEST_LOCAL_REDIS_PORT="$port"
export TEST_LOCAL_REDIS_CONTAINER="$container"
export TEST_LOCAL_REDIS_OWNER="$token"
npx vitest run tests/integration/local-redis-producer.test.ts
if [[ "${TEST_JOINT_COVERAGE:-}" == 1 && "${TEST_OWNED_JOINT_PG:-}" == 1 ]]; then
  npm run test:coverage
elif [[ "${TEST_OWNED_JOINT_PG:-}" == 1 ]]; then
  npx vitest run tests/integration/local-stream-joint.test.ts
fi
