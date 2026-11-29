#!/usr/bin/env bash
set -euo pipefail
# Reject routing overrides before looking at any daemon or endpoint.
for name in ${!DOCKER_@} ${!PG@} \
  TEST_DATABASE_URL TEST_ACCOUNT_MAILHOG DATABASE_URL REDIS_URL; do
  if [[ -v "$name" ]]; then
    echo "Refusing inherited fixture target: $name" >&2
    exit 1
  fi
done

# Verify the listening local Unix socket is actually held by root-owned
# dockerd in this process's network and mount namespaces. Docker can be
# socket-activated by systemd, so SO_PEERCRED alone is not sufficient.
# Only read-only proc/socket metadata is inspected; no daemon command is sent.
/usr/bin/sudo -n /usr/bin/python3 - <<'PY'
import os, stat, sys
path = '/run/docker.sock'
try:
    st = os.lstat(path)
    if not stat.S_ISSOCK(st.st_mode) or st.st_uid != 0 or os.path.realpath(path) != path:
        raise ValueError('invalid socket')
    with open('/proc/net/unix', encoding='ascii') as f:
        lines = [line.split() for line in f if line.rstrip().endswith(' ' + path)]
    inodes = {line[6] for line in lines if len(line) >= 8 and line[3] == '00010000'}
    if len(inodes) != 1:
        raise ValueError('missing local listener')
    target = 'socket:[' + next(iter(inodes)) + ']'
    own_net = os.readlink('/proc/self/ns/net')
    own_mnt = os.readlink('/proc/self/ns/mnt')
    found = False
    for name in os.listdir('/proc'):
        if not name.isdigit():
            continue
        root = '/proc/' + name
        try:
            if (os.stat(root).st_uid != 0 or os.readlink(root + '/exe') != '/usr/bin/dockerd'
                or os.readlink(root + '/ns/net') != own_net or os.readlink(root + '/ns/mnt') != own_mnt):
                continue
            for fd in os.listdir(root + '/fd'):
                try:
                    if os.readlink(root + '/fd/' + fd) == target:
                        found = True
                        break
                except OSError:
                    pass
        except OSError:
            pass
        if found:
            break
    if not found:
        raise ValueError('listener is not same-runner dockerd')
except (OSError, ValueError):
    print('Refusing unverified local Docker daemon.', file=sys.stderr)
    sys.exit(1)
PY
