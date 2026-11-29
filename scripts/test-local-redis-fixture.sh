#!/usr/bin/env bash
set -euo pipefail
# Own exactly one disposable, loopback-bound container; never inspect or
# clean up ambient endpoints. No persistent volume or Redis disk persistence.
/bin/bash scripts/local-fixture-guard.sh
local_docker() { env -i PATH=/usr/bin:/bin HOME=/tmp/opencode /usr/bin/docker --host unix:///run/docker.sock "$@"; }
joint="${TEST_OWNED_JOINT_PG:-0}"
if [[ "$joint" == 1 ]]; then
  pg_id="${TEST_LOCAL_PG_CONTAINER:-}" pg_owner="${TEST_LOCAL_PG_OWNER:-}"
  [[ "$pg_id" =~ ^[a-f0-9]{64}$ && "$pg_owner" =~ ^[a-f0-9]{32}$ ]] || { echo 'Invalid owned PG identity' >&2; exit 1; }
  info="$(local_docker inspect --format '{{index .Config.Labels "url-local-pg"}}|{{.Config.Image}}|{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostIp}}|{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}|{{len .Mounts}}|{{index .HostConfig.Tmpfs "/var/lib/postgresql/data"}}|{{.State.Running}}' "$pg_id")"
  IFS='|' read -r actual image host pg_port mounts tmpfs running <<<"$info"
  [[ "$actual" == "$pg_owner" && "$image" == 'postgres@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab' &&
     "$host" == 127.0.0.1 && "$pg_port" =~ ^[0-9]+$ && "$mounts" == 0 && -n "$tmpfs" && "$running" == true &&
     "${TEST_ACCOUNT_DATABASE_URL:-}" == "postgres://postgres@127.0.0.1:$pg_port/account_auth_test" ]] ||
    { echo 'Unverified owned PG fixture' >&2; exit 1; }
else
  for name in TEST_ACCOUNT_DATABASE_URL TEST_LOCAL_PG_CONTAINER TEST_LOCAL_PG_OWNER TEST_JOINT_COVERAGE; do
    [[ ! -v "$name" ]] || { echo "Refusing inherited fixture input: $name" >&2; exit 1; }
  done
fi
token="$(/usr/bin/node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")"
port="$(/usr/bin/node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
container="url-local-redis-$token"
cleanup() {
  /bin/bash scripts/local-fixture-guard.sh || { echo 'Cannot verify daemon for Redis cleanup' >&2; return 1; }
  owner="$(local_docker inspect --format '{{index .Config.Labels "url-local-fixture"}}' "$container" 2>/dev/null || true)"
  if [[ "$owner" == "$token" ]]; then local_docker rm -f "$container" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
local_docker run -d --rm --pull never --name "$container" --label "url-local-fixture=$token" \
  --network host \
  --tmpfs /data:rw,noexec,nosuid,size=8m \
  redis@sha256:02419de7eddf55aa5bcf49efb74e88fa8d931b4d77c07eff8a6b2144472b6952 \
  redis-server --bind 127.0.0.1 --port "$port" --save '' --appendonly no --maxmemory 64mb --maxmemory-policy noeviction >/dev/null
container_id="$(local_docker inspect --format '{{.Id}}' "$container")"
# Inspect only this owned process. If the chosen ephemeral port raced, Redis
# exits instead of this fixture connecting to a pre-existing listener.
ready=0
for _ in {1..50}; do
  if local_docker logs "$container" 2>&1 | grep -q 'Ready to accept connections'; then ready=1; break; fi
  if [[ "$(local_docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null || true)" != true ]]; then break; fi
  sleep 0.05
done
[[ "$ready" == 1 ]] || { echo 'Owned Redis failed to bind loopback' >&2; exit 1; }
clean=(env -i PATH=/usr/bin:/bin HOME=/tmp/opencode TMPDIR=/tmp/opencode
  TEST_LOCAL_REDIS_PORT="$port" TEST_LOCAL_REDIS_CONTAINER="$container_id" TEST_LOCAL_REDIS_OWNER="$token")
if [[ "$joint" == 1 ]]; then
  clean+=(TEST_OWNED_JOINT_PG=1 TEST_ACCOUNT_DATABASE_URL="$TEST_ACCOUNT_DATABASE_URL"
    TEST_LOCAL_PG_CONTAINER="$pg_id" TEST_LOCAL_PG_OWNER="$pg_owner")
fi
"${clean[@]}" /usr/bin/npx vitest run tests/integration/local-redis-producer.test.ts
if [[ "${TEST_JOINT_COVERAGE:-}" == 1 && "$joint" == 1 ]]; then
  "${clean[@]}" /usr/bin/npm run test:coverage
elif [[ "$joint" == 1 ]]; then
  "${clean[@]}" /usr/bin/npx vitest run tests/integration/local-stream-joint.test.ts
fi
