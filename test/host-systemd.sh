#!/usr/bin/env bash
#
# host-systemd.sh — whole runs of a host script on a system with systemd.
# Started by test/integration.sh inside a booted container:
#
#   host-systemd.sh socket    ssh.socket holds port 22, ssh.service runs as well
#   host-systemd.sh service   ssh.service alone
#
#   /host/*.sh   the scripts written by test/host-script-variants.js
#   /ca.pem      the CA of the test server
#   /ssh_key     the SSH key of PERSON and of a local user
#   PERSON       a person in Kanidm who can log in
#   KANIDM_IP    the address of the test server, which has to be "localhost" here
#
set -euo pipefail

MODE=$1
SCRIPT=/host/key-sshpw-nosudo.sh
OVERRIDE=/run/systemd/system/ssh.service.d/99-test.conf

fail() {
  printf 'FAILED (%s): %s\n' "$MODE" "$*"
  [ ! -f /tmp/out ] || { echo '--- output'; cat /tmp/out; }
  echo '--- ssh.service, ssh.socket'
  systemctl --no-pager --lines=0 status ssh.service ssh.socket || true
  journalctl --no-pager --lines=40 --unit=ssh.service --unit=ssh.socket --unit=kanidm-unixd.service || true
  exit 1
} >&2
trap 'fail "line $LINENO"' ERR
has() { grep -qF -- "$1" /tmp/out || fail "\"$1\" expected from $2"; }
hasnt() { if grep -qF -- "$1" /tmp/out; then fail "\"$1\" not expected from $2"; fi; }

banner() {
  local line
  # shellcheck disable=SC2016 # for the inner shell
  line=$(timeout 5 bash -c 'exec 3<> /dev/tcp/127.0.0.1/22 && read -r line <&3 && echo "$line"' < /dev/null 2> /dev/null) || return 1
  [[ $line == SSH-2.0-* ]]
}
connect() { # user command
  ssh -i /root/key -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR "$1@127.0.0.1" "$2"
}

# A session opened before all runs. It must survive every one of them.
PINGS=0
session_alive() {
  PINGS=$((PINGS + 1))
  (trap '' PIPE; echo "ping $PINGS" >&7) 2> /dev/null || return 1
  for _ in {1..50}; do
    ! grep -qx "got ping $PINGS" /tmp/session || return 0
    sleep 0.1
  done
  return 1
}

# The state of the units comes first: a connection to ssh.socket would start a
# service that has failed, and hide it.
healthy() { # label
  systemctl is-active --quiet ssh.service || fail "$1: ssh.service is $(systemctl is-active ssh.service)"
  if [ "$MODE" = socket ]; then
    systemctl is-active --quiet ssh.socket || fail "$1: ssh.socket is not active"
  else
    ! systemctl is-active --quiet ssh.socket || fail "$1: ssh.socket is active"
  fi
  banner || fail "$1: SSH does not answer"
  session_alive || fail "$1: the open session is gone"
}

enroll() { printf 'yes\nyes\nyes\n' | bash "$SCRIPT" --test-user "$PERSON" > /tmp/out 2>&1; }
undo() { bash "$SCRIPT" --rollback <<< yes > /tmp/out 2>&1; }
configuration() {
  find /etc/ssh /etc/pam.d /etc/nsswitch.conf /etc/apt /etc/sudoers.d -type f -exec sha256sum {} + | sort -k 2
  find /etc/kanidm -type f 2> /dev/null || true
}

# --- The host ---------------------------------------------------------------------
# Until the end of the start: it cleans /tmp, for example.
for _ in {1..120}; do
  case "$(systemctl is-system-running 2> /dev/null || true)" in running|degraded) break ;; esac
  sleep 0.5
done
[ "$(cat /proc/1/comm)" = systemd ] || fail 'systemd is not running'
cp /ca.pem /usr/local/share/ca-certificates/kanidm-test.crt
update-ca-certificates > /tmp/out 2>&1
systemd-run --quiet --unit=test-forward socat TCP-LISTEN:18443,bind=127.0.0.1,reuseaddr,fork "TCP:$KANIDM_IP:8443"
for _ in {1..50}; do ! curl -sS -o /dev/null https://localhost:18443/ 2> /tmp/out || break; sleep 0.2; done
curl -sS -o /dev/null https://localhost:18443/ > /tmp/out 2>&1 || fail 'the test server cannot be reached'
install -m 600 /ssh_key /root/key
useradd --create-home --shell /bin/bash local1
echo 'root:test' | chpasswd
install -d -o local1 -g local1 -m 700 ~local1/.ssh
ssh-keygen -y -f /root/key > ~local1/.ssh/authorized_keys

systemctl stop ssh.service ssh.socket
if [ "$MODE" = socket ]; then
  systemctl enable ssh.socket ssh.service > /tmp/out 2>&1
  systemctl start ssh.socket
else
  systemctl disable ssh.socket > /tmp/out 2>&1
  systemctl enable ssh.service > /tmp/out 2>&1
  systemctl daemon-reload
fi
systemctl start ssh.service
mkfifo /tmp/typed
# shellcheck disable=SC2016 # for the shell of that session
connect local1 'while read -r line; do echo "got $line"; done' < /tmp/typed > /tmp/session 2>&1 &
exec 7> /tmp/typed
rm -f /tmp/out
healthy 'before the first run'
configuration > /tmp/before

# --- A run and its undo -------------------------------------------------------------
enroll || fail 'the run failed'
has '== Done' 'the run'
healthy 'after the run'
# shellcheck disable=SC2016 # for the shell of that session
connect "$PERSON" 'id; echo "home $HOME $(pwd)"' > /tmp/login 2>&1 || { cat /tmp/login; fail "$PERSON cannot log in"; }
grep -q 'uid=20001' /tmp/login || fail "$PERSON is not the Kanidm user: $(cat /tmp/login)"
if ! grep -q '^home /home/' /tmp/login || grep -q 'Could not chdir' /tmp/login; then
  fail "$PERSON has no home directory: $(cat /tmp/login)"
fi
undo || fail 'the undo failed'
has 'Everything is as it was before the run.' 'the undo'
healthy 'after the undo'
configuration | diff /tmp/before - || fail 'the undo did not restore the configuration'

# --- SSH stops when it reads the new configuration ------------------------------------
# The reload command itself succeeds, as it did on a real host.
override() { # condition under which SSH does not work
  mkdir -p "$(dirname "$OVERRIDE")"
  printf '#!/bin/sh\nif %s; then echo "stopped on purpose"; exit 1; fi\n' "$1" > /usr/local/sbin/test-ssh-start
  # shellcheck disable=SC2016 # MAINPID is for that script
  printf '#!/bin/sh\nif %s; then echo "stopped on purpose"; kill -KILL "$MAINPID"; else kill -HUP "$MAINPID"; fi\n' "$1" > /usr/local/sbin/test-ssh-reload
  chmod +x /usr/local/sbin/test-ssh-*
  printf '[Service]\nExecStartPre=/usr/local/sbin/test-ssh-start\nExecReload=\nExecReload=/usr/local/sbin/test-ssh-reload\n' > "$OVERRIDE"
  systemctl daemon-reload
}
override 'grep -qs kanidm_ssh_authorizedkeys /etc/ssh/sshd_config.d/10-kanidm.conf'
if enroll; then fail 'the run did not notice that SSH had stopped'; fi
has 'Last log lines of ssh.service:' 'the failed run'
has 'stopped on purpose' 'the failed run'
has 'Everything is as it was before the run.' 'the failed run'
healthy 'after the failed run'
configuration | diff /tmp/before - || fail 'the failed run left changes'

# --- SSH cannot be brought back ---------------------------------------------------------
rm "$OVERRIDE"
systemctl daemon-reload
enroll || fail 'the second run failed'
healthy 'after the second run'
override true
if undo; then fail 'the undo did not notice that SSH had stopped'; fi
hasnt 'Everything is as it was before the run.' 'the undo without SSH'
has 'SSH does not work' 'the undo without SSH'
has 'stopped on purpose' 'the undo without SSH'
sed -n 's/^    \(systemctl .*\)$/\1/p' /tmp/out > /tmp/remedy
[ -s /tmp/remedy ] || fail 'no command to start SSH again'
rm "$OVERRIDE"
systemctl daemon-reload
bash -e /tmp/remedy || fail 'the suggested command failed'
healthy 'after the suggested command'
undo || fail 'the repeated undo failed'
has 'Everything is as it was before the run.' 'the repeated undo'
healthy 'after the repeated undo'
configuration | diff /tmp/before - || fail 'the repeated undo did not restore the configuration'

printf 'run, login, undo, SSH stopped by the run and SSH stopped by the undo passed\n'
