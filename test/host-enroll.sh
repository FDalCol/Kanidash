#!/usr/bin/env bash
#
# host-enroll.sh — tests the generated host scripts inside a container.
# Started by test/integration.sh, which provides a real Kanidm server:
#
#   /host/*.sh   the scripts written by test/host-script-variants.js
#   /ca.pem      the CA of the test server
#   EXPECT       "ok", or "refused" for a server without a safe client
#   USED_GID     the number of an account that exists in Kanidm
#
# Only dry runs: a container has no systemd, so a real run must stop.
#
set -euo pipefail

die() { printf 'FAILED: %s\n' "$*" >&2; [ ! -f /tmp/out ] || cat /tmp/out >&2; exit 1; }
has() { grep -qF -- "$1" /tmp/out || die "\"$1\" expected${2:+ from $2}"; }
hasnt() { if grep -qF -- "$1" /tmp/out; then die "\"$1\" not expected${2:+ from $2}"; fi; }

# Every file and link with its size, owner, mode and time; folders by name.
snapshot() {
  find /etc /usr /var/lib /var/backups /run -xdev \
    \( -type d -printf '%p %m %u\n' \) -o -printf '%p %m %u %s %T@ %l\n' | sort
}

export DEBIAN_FRONTEND=noninteractive
{ apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates curl gpg openssh-server libpam-runtime sudo diffutils; } > /tmp/out 2>&1 || die "apt-get"
cp /ca.pem /usr/local/share/ca-certificates/kanidm-test.crt
update-ca-certificates > /tmp/out 2>&1 || die "update-ca-certificates"
[ ! -e /run/systemd/system ] || die "this container runs systemd"

snapshot > /tmp/before
if [ "$EXPECT" = refused ]; then
  if bash /host/key-sshpw-nosudo.sh --dry-run < /dev/null > /tmp/out 2>&1; then die "the old server was accepted"; fi
  has 'only supports clients older than 1.11.3'
  snapshot | diff /tmp/before - || die "the refused run changed the host"
  exit 0
fi

count=0
for script in /host/{key,password}-*.sh; do
  bash "$script" --dry-run < /dev/null > /tmp/out 2>&1 || die "dry run of $script"
  count=$((count + 1))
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
[ "$count" -eq 8 ] || die "8 scripts expected, $count found"

if yes yes | bash /host/key-sshpw-nosudo.sh > /tmp/out 2>&1; then die "a real run started without systemd"; fi
has 'not running systemd'
if bash /host/key-sshpw-nosudo.sh --rollback < /dev/null > /tmp/out 2>&1; then die "undo without a run"; fi
has 'there is no run to undo'
bash /host/key-sshpw-nosudo.sh --check < /dev/null > /tmp/out 2>&1 || die "--check"
has 'none is used in Kanidm'
snapshot | diff /tmp/before - || die "a dry run changed the host"

# A local user with a free number passes, one with a number in use does not.
useradd --no-create-home --uid 23456 free_number
bash /host/key-sshpw-nosudo.sh --check < /dev/null > /tmp/out 2>&1 || die "--check refused a free number"
has 'none is used in Kanidm'
useradd --no-create-home --uid "$USED_GID" used_number
for option in --check --dry-run; do
  if bash /host/key-sshpw-nosudo.sh "$option" < /dev/null > /tmp/out 2>&1; then die "$option accepted a number in use"; fi
  has "number $USED_GID belongs to the local user used_number"
done
userdel used_number

# Name lookup order, with this system's awk.
# shellcheck source=js/host-enroll.sh
. /host/key-sshpw-nosudo.sh
NSSWITCH=/tmp/nsswitch
order() { # line expected
  local got
  printf '%s\n' "$1" > "$NSSWITCH"
  got=$(order_nsswitch)
  [ "$got" = "$2" ] || die "nsswitch: '$1' became '$got'"
  printf '%s\n' "$got" > "$NSSWITCH"
  [ "$(order_nsswitch)" = "$got" ] || die "nsswitch: a second run changed '$got'"
}
order 'passwd: files systemd' 'passwd: kanidm files systemd'
order 'group:	systemd files kanidm # note' 'group:	kanidm files systemd # note'
order 'passwd: files [NOTFOUND=return UNAVAIL=continue] systemd sss' 'passwd: kanidm files [NOTFOUND=return UNAVAIL=continue] sss systemd'
order 'group: files [SUCCESS=merge] systemd' 'group: kanidm files [SUCCESS=merge] systemd'
order 'group:' 'group: kanidm'
order 'shadow: files systemd' 'shadow: files systemd'

# The package choice, for servers that do not exist yet as well.
versions=$'1.11.2-1\n1.11.3-1\n1.12.2-1\n1.12.3-1\n1.12.10-1\n1.13.0-1'
choose() { SERVER_VERSION=$1; [ "$(newest_client <<< "$versions")" = "$2" ] || die "client for server $1"; }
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
    -o Dir::Cache="$APT/cache" "$command" > /tmp/out 2>&1 || die "apt-get $command"
  sed -n 's/^Inst \([^ ]*\) \[[^]]*\] (\([^ ]*\) .*/\1=\2/p' /tmp/out | sort | tr '\n' ' '
}
all_at() { [ -z "$1" ] || printf 'kanidm-unixd=%s libnss-kanidm=%s libpam-kanidm=%s ' "$1" "$1" "$1"; }
pins() { # minor from expected offered...
  local minor=$1 from=$2 expected=$3 command got
  shift 3
  if [ "$minor" = none ]; then : > "$APT/preferences"; else package_pins "$minor" > "$APT/preferences"; fi
  for command in upgrade dist-upgrade; do
    got=$(upgrade "$command" "$from" "$@")
    [ "$got" = "$(all_at "$expected")" ] || die "pin $minor, $command from $from with $*: got '$got'"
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
printf 'passed\n'
