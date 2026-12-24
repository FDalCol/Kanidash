#!/usr/bin/env bash
#
# host-enroll.sh — tests the generated host scripts inside a container.
# Started by test/integration.sh, which provides a real Kanidm server:
#
#   /host/*.sh   the scripts written by test/host-script-variants.js
#   /ca.pem      the CA of the test server
#   KANIDM       the version of the test server
#   USED_GID     the number of a person in Kanidm
#   USED_GROUP   the number of a group in Kanidm
#
# Only dry runs: a container has no systemd, so a real run must stop.
#
set -euo pipefail

fail() { printf 'FAILED: %s\n' "$*" >&2; [ ! -f /tmp/out ] || cat /tmp/out >&2; exit 1; }
has() { grep -qF -- "$1" /tmp/out || fail "\"$1\" expected${2:+ from $2}"; }
hasnt() { if grep -qF -- "$1" /tmp/out; then fail "\"$1\" not expected${2:+ from $2}"; fi; }

# Every file and link with its size, owner, mode and time; folders by name.
snapshot() {
  find /etc /usr /var/lib /var/backups /run -xdev \
    \( -type d -printf '%p %m %u\n' \) -o -printf '%p %m %u %s %T@ %l\n' | sort
}

export DEBIAN_FRONTEND=noninteractive
{ apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates curl gpg openssh-server libpam-runtime sudo diffutils; } > /tmp/out 2>&1 || fail "apt-get"
cp /ca.pem /usr/local/share/ca-certificates/kanidm-test.crt
update-ca-certificates > /tmp/out 2>&1 || fail "update-ca-certificates"
[ ! -e /run/systemd/system ] || fail "this container runs systemd"

snapshot > /tmp/before
count=0
# Kanidm 1.10 has no safe client: every script must refuse it, for that reason.
if [[ $KANIDM == 1.10.* ]]; then
  for script in /host/{key,password}-*.sh; do
    if bash "$script" --dry-run < /dev/null > /tmp/out 2>&1; then fail "$script accepted Kanidm $KANIDM"; fi
    count=$((count + 1))
    has "Kanidm server: $KANIDM at " "$script"
    has "ERROR: Kanidm $KANIDM only supports clients older than 1.11.3, which have a high-severity flaw. Upgrade the server first." "$script"
    hasnt 'Dry run' "$script"
  done
  [ "$count" -eq 8 ] || fail "8 scripts expected, $count found"
  snapshot | diff /tmp/before - || fail "a refused run changed the host"
  printf 'all %s scripts refused Kanidm %s, as they must\n' "$count" "$KANIDM"
  exit 0
fi

for script in /host/{key,password}-*.sh; do
  bash "$script" --dry-run < /dev/null > /tmp/out 2>&1 || fail "dry run of $script"
  count=$((count + 1))
  has "Kanidm server: $KANIDM at " "$script"
  has "kanidm-unixd to use: ${KANIDM%.*}." "$script"
  has 'Repository key: EA20E95D68A65191FE8CE79576CC814060B23E66' "$script"
  has 'AuthorizedKeysCommand /usr/sbin/kanidm_ssh_authorizedkeys %U' "$script"
  has '+passwd:         kanidm files' "$script"
  has 'Dry run: nothing was changed' "$script"
  hasnt NOPASSWD "$script"
  case "$script" in
    *key-*) has 'new: /usr/share/pam-configs/kanidm' "$script"; hasnt 'Auth-Type' "$script" ;;
    *) hasnt '/usr/share/pam-configs/kanidm' "$script" ;;
  esac
  case "$script" in
    *-nosshpw-*) has 'PasswordAuthentication no' "$script" ;;
    *) hasnt 'PasswordAuthentication no' "$script" ;;
  esac
  case "$script" in
    *-sudo.sh) has '%#20003 ALL=(ALL:ALL) ALL' "$script" ;;
    *) hasnt '/etc/sudoers.d' "$script" ;;
  esac
done
[ "$count" -eq 8 ] || fail "8 scripts expected, $count found"

if yes yes | bash /host/key-sshpw-nosudo.sh > /tmp/out 2>&1; then fail "a real run started without systemd"; fi
has 'not running systemd'
if bash /host/key-sshpw-nosudo.sh --rollback < /dev/null > /tmp/out 2>&1; then fail "undo without a run"; fi
has 'there is no run to undo'
bash /host/key-sshpw-nosudo.sh --check < /dev/null > /tmp/out 2>&1 || fail "--check"
has 'none is used in Kanidm'
snapshot | diff /tmp/before - || fail "a dry run changed the host"

# A local user with a free number passes, one with a number in use does not:
# neither the number of a person nor that of a group.
useradd --no-create-home --uid 23456 free_number
bash /host/key-sshpw-nosudo.sh --check < /dev/null > /tmp/out 2>&1 || fail "--check refused a free number"
has 'none is used in Kanidm'
for number in "$USED_GID" "$USED_GROUP"; do
  useradd --no-create-home --uid "$number" used_number
  for option in --check --dry-run; do
    if bash /host/key-sshpw-nosudo.sh "$option" < /dev/null > /tmp/out 2>&1; then fail "$option accepted a number in use"; fi
    has "number $number belongs to the local user used_number and is also used in Kanidm"
  done
  userdel used_number
done

# /run/sshd, which sshd -t needs: whole runs, with a systemctl that answers for
# the units. UNITS holds the active ones; "broken" stands for no clear answer.
# shellcheck disable=SC2329 # exported, the scripts call it
systemctl() {
  local unit code=3
  [ "$1" = is-active ] || return 0
  shift
  [ "$1" != --quiet ] || shift
  [ -z "${FILL:-}" ] || : > /run/sshd/used
  if [ "${UNITS:-}" = broken ]; then echo 'Failed to connect to bus' >&2; return 1; fi
  for unit in "$@"; do
    case " ${UNITS:-} " in *" $unit "*) echo active; code=0 ;; *) echo inactive ;; esac
  done
  return "$code"
}
export -f systemctl
sed 's#^KANIDM_URL=.*#KANIDM_URL="https://localhost:1"#' /host/key-sshpw-nosudo.sh > /tmp/unreachable.sh
stop_run() { # how the run ends — sets CODE
  CODE=0
  case "$1" in
    dry-run) bash /host/key-sshpw-nosudo.sh --dry-run < /dev/null > /tmp/out 2>&1 || CODE=$? ;;
    no) bash /host/key-sshpw-nosudo.sh <<< no > /tmp/out 2>&1 || CODE=$? ;;
    error) bash /tmp/unreachable.sh > /tmp/out 2>&1 < /dev/null || CODE=$? ;;
    ctrl-c)
      rm -f /tmp/keys /tmp/out && mkfifo /tmp/keys
      set -m # else a background job ignores SIGINT
      bash /host/key-sshpw-nosudo.sh < /tmp/keys > /tmp/out 2>&1 &
      set +m
      exec 9> /tmp/keys
      for _ in {1..300}; do ! grep -qs 'Type "yes"' /tmp/out || break; sleep 0.2; done
      has 'Type "yes"' "the run to interrupt"
      kill -INT "$!"
      wait "$!" || CODE=$?
      exec 9>&-
      ;;
    rollback)
      mkdir -p /var/backups/kanidm-host-enroll/test/files
      echo no > /var/backups/kanidm-host-enroll/test/diverted
      : > /var/backups/kanidm-host-enroll/test/version-before
      # shellcheck disable=SC2016 # dpkg-query fields
      dpkg-query -W -f='${db:Status-Abbrev} ${Package}\n' | awk '$1 == "ii" { print $2 }' | LC_ALL=C sort -u \
        > /var/backups/kanidm-host-enroll/test/packages-before
      bash /host/key-sshpw-nosudo.sh --rollback <<< yes > /tmp/out 2>&1 || CODE=$?
      has 'Everything is as it was before the run.' "$1"
      rm -r /var/backups/kanidm-host-enroll
      ;;
  esac
}
folder() { # end code gone|stays label — /run/sshd is missing before the run
  rm -rf /run/sshd
  stop_run "$1"
  [ "$CODE" -eq "$2" ] || fail "$4, $1: exit code $CODE instead of $2"
  if [ -d /run/sshd ]; then [ "$3" = stays ] || fail "$4, $1: /run/sshd is still there"
  else [ "$3" = gone ] || fail "$4, $1: /run/sshd was removed"; fi
}
mkdir -p /run/systemd/system
export UNITS='' FILL=''
folder dry-run 0 gone 'created by the script'
folder no 1 gone 'created by the script'
folder error 1 gone 'created by the script'
folder ctrl-c 130 gone 'created by the script'
folder rollback 0 gone 'created by the script'
for UNITS in ssh.service sshd.service ssh.socket 'ssh.service ssh.socket' broken; do
  folder dry-run 0 stays "with $UNITS"
  folder no 1 stays "with $UNITS"
done
UNITS=''
FILL=yes
folder no 1 stays 'not empty'
[ -e /run/sshd/used ] || fail 'not empty: the file inside is gone'
FILL=''
for how in dry-run:0 no:1; do
  rm -rf /run/sshd && mkdir -m 0700 /run/sshd
  stop_run "${how%:*}"
  [ "$CODE" -eq "${how#*:}" ] || fail "already there, $how: exit code $CODE"
  [ "$(stat -c %a /run/sshd)" = 700 ] || fail "already there, $how: /run/sshd changed"
done
# An SSH server that systemd does not know about.
(printf sshd > "/proc/$BASHPID/comm"; while :; do sleep 1; done) &
server=$!
sleep 0.5
[ "$(cat "/proc/$server/comm")" = sshd ] || fail 'the process standing in for sshd'
folder no 1 stays 'with an sshd process'
kill "$server"
wait "$server" 2>/dev/null || true
folder no 1 gone 'without the sshd process'
rmdir /run/systemd/system
unset -f systemctl
unset UNITS FILL

# Name lookup order, with this system's awk.
# shellcheck source=js/host-enroll.sh
. /host/key-sshpw-nosudo.sh

# The server version, with answers as curl prints them. Without a valid header
# the script must stop and say why.
answer=''
curl() { printf '%b' "$answer"; }
for answer in 'HTTP/2 401 \r\nx-kanidm-version: 1.12.4\r\n\r\n' \
  'HTTP/1.1 200 Connection established\r\n\r\nHTTP/1.1 401 Unauthorized\r\nX-KANIDM-VERSION: 1.12.4\r\n\r\n'; do
  read_server_version > /tmp/out 2>&1 || fail "version not read from: $answer"
  [ "$SERVER_VERSION" = 1.12.4 ] || fail "wrong version: $SERVER_VERSION"
done
refused() { # answer message
  answer=$1
  if (read_server_version) > /tmp/out 2>&1; then fail "accepted: $answer"; fi
  has "$2" "$answer"
}
no_version='without a valid X-KANIDM-VERSION header'
refused 'HTTP/2 401 \r\ncontent-type: application/json\r\n\r\n' "(HTTP 401) $no_version"
refused 'HTTP/2 401 \r\ncontent-type: application/json\r\n\r\n' 'A reverse proxy in front of Kanidm may be removing it'
refused 'HTTP/2 200 \r\ncontent-type: text/html\r\n\r\n' "(HTTP 200) $no_version"
refused 'HTTP/1.1 502 Bad Gateway\r\n\r\n' "(HTTP 502) $no_version"
refused 'HTTP/2 401 \r\nx-kanidm-version: \r\n\r\n' "$no_version"
refused 'HTTP/2 401 \r\nx-kanidm-version: hidden\r\n\r\n' "$no_version"
refused 'HTTP/2 503 \r\nx-kanidm-version: 1.12.4\r\n\r\n' 'is not working (HTTP 503)'
unset -f curl

NSSWITCH=/tmp/nsswitch
order() { # line expected
  local got
  printf '%s\n' "$1" > "$NSSWITCH"
  got=$(order_nsswitch)
  [ "$got" = "$2" ] || fail "nsswitch: '$1' became '$got'"
  printf '%s\n' "$got" > "$NSSWITCH"
  [ "$(order_nsswitch)" = "$got" ] || fail "nsswitch: a second run changed '$got'"
}
order 'passwd: files systemd' 'passwd: kanidm files systemd'
order 'group:	systemd files kanidm # note' 'group:	kanidm files systemd # note'
order 'passwd: files [NOTFOUND=return UNAVAIL=continue] systemd sss' 'passwd: kanidm files [NOTFOUND=return UNAVAIL=continue] sss systemd'
order 'group: files [SUCCESS=merge] systemd' 'group: kanidm files [SUCCESS=merge] systemd'
order 'group:' 'group: kanidm'
order 'shadow: files systemd' 'shadow: files systemd'

# The package choice, for servers that do not exist yet as well.
versions=$'1.11.2-1\n1.11.3-1\n1.12.2-1\n1.12.3-1\n1.12.10-1\n1.13.0-1'
choose() { SERVER_VERSION=$1; [ "$(newest_client <<< "$versions")" = "$2" ] || fail "client for server $1"; }
choose 1.10.9 ''
choose 1.11.0 1.11.3-1
choose 1.12.4 1.12.10-1
choose 1.13.1 1.13.0-1
choose 1.14.0 1.13.0-1
choose 2.13.0 ''

# The package pins, with this system's apt: a simulated upgrade of a host with
# FROM installed, while the repository offers the other versions.
APT=/tmp/apt
mkdir -p "$APT/lists/partial" "$APT/cache"
ARCH=$(dpkg --print-architecture)
printf 'deb [arch=%s trusted=yes] %s test stable\n' "$ARCH" "$PPA_URL" > "$APT/sources.list"
entries() { # version [status line]
  local name depends
  for name in "${PACKAGES[@]}"; do
    depends=''
    [ "$name" != kanidm-unixd ] || depends="Depends: libpam-kanidm (= $1), libnss-kanidm (= $1)"$'\n'
    printf 'Package: %s\n%sVersion: %s\nArchitecture: %s\nMaintainer: test\n%sFilename: a\nSize: 1\nDescription: test\n\n' \
      "$name" "${2:-}" "$1" "$ARCH" "$depends"
  done
}
upgrade() { # command from offered... — prints the new versions
  local command=$1 from=$2 version
  shift 2
  entries "$from" $'Status: install ok installed\n' > "$APT/status"
  for version in "$@"; do entries "$version"; done \
    > "$APT/lists/kanidm.github.io_kanidm%5fppa_dists_test_stable_binary-${ARCH}_Packages"
  rm -f "$APT"/cache/*.bin
  apt-get -s -o Dir::State::lists="$APT/lists" -o Dir::State::status="$APT/status" \
    -o Dir::Etc::sourcelist="$APT/sources.list" -o Dir::Etc::sourceparts=/dev/null \
    -o Dir::Etc::preferences="$APT/preferences" -o Dir::Etc::preferencesparts=/dev/null \
    -o Dir::Cache="$APT/cache" "$command" > /tmp/out 2>&1 || fail "apt-get $command"
  sed -n 's/^Inst \([^ ]*\) \[[^]]*\] (\([^ ]*\) .*/\1=\2/p' /tmp/out | sort | tr '\n' ' '
}
all_at() { [ -z "$1" ] || printf 'kanidm-unixd=%s libnss-kanidm=%s libpam-kanidm=%s ' "$1" "$1" "$1"; }
pins() { # minor from expected offered...
  local minor=$1 from=$2 expected=$3 command got
  shift 3
  if [ "$minor" = none ]; then : > "$APT/preferences"; else package_pins "$minor" > "$APT/preferences"; fi
  for command in upgrade dist-upgrade; do
    got=$(upgrade "$command" "$from" "$@")
    [ "$got" = "$(all_at "$expected")" ] || fail "pin $minor, $command from $from with $*: got '$got'"
  done
}
pins 12 1.12.3-1 1.12.4-1 1.12.3-1 1.12.4-1 1.13.0-1
pins 12 1.12.3-1 1.12.10-1 1.12.4-1 1.12.10-1 1.13.0-1 1.20.0-1
pins 11 1.11.3-1 1.11.4-1 1.11.4-1 1.12.4-1
pins 12 1.12.4-1 '' 1.12.4-1 1.13.0-1
pins 12 1.12.4-1 '' 1.13.0-1 1.14.0-1
# Without the pins the same upgrade does change the minor version.
pins none 1.12.3-1 1.13.0-1 1.12.4-1 1.13.0-1

trap - EXIT
printf '%s dry runs completed against Kanidm %s; numbers, /run/sshd, version, name order, package choice and apt pins passed\n' "$count" "$KANIDM"
