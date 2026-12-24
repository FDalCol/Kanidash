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
trap 'echo "FAILED at line $LINENO" >&2' ERR
has() { grep -qF -- "$1" /tmp/out || fail "\"$1\" expected${2:+ from $2}"; }
hasnt() { if grep -qF -- "$1" /tmp/out; then fail "\"$1\" not expected${2:+ from $2}"; fi; }

comes_before() { # text text — in the output
  local first second
  first=$(grep -nF -m 1 -- "$1" /tmp/out | cut -d: -f1) || first=0
  second=$(grep -nF -m 1 -- "$2" /tmp/out | cut -d: -f1) || second=0
  [ "$first" -gt 0 ] && [ "$first" -lt "$second" ] || fail "\"$1\" expected before \"$2\""
}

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
  has 'WARNING: no local account can become root without Kanidm' "$script"
  hasnt 'PAM profile in the Kanidm package has changed' "$script"
  hasnt 'Options that will be lost' "$script"
  hasnt 'Names and home directories that will change' "$script"
  # The new configuration as shown, for the test with the real kanidm-unixd.
  sed -n '/^new: \/etc\/kanidm\/unixd$/,/^[^ ]*:/p' /tmp/out | sed -n 's/^    //p' > "/tmp/unixd-$(basename "$script" .sh)"
  hasnt NOPASSWD "$script"
  case "$script" in
    *key-*) has 'new: /usr/share/pam-configs/kanidm' "$script"; hasnt 'Auth-Type' "$script" ;;
    *) hasnt '/usr/share/pam-configs/kanidm' "$script" ;;
  esac
  case "$script" in
    *-nosshpw-*) has 'PasswordAuthentication no' "$script"; format=name ;;
    *) hasnt 'PasswordAuthentication no' "$script"; format=spn ;;
  esac
  case "$script" in
    *-sudo.sh) has '%#20003 ALL=(ALL:ALL) ALL' "$script"; skel=true ;;
    *) hasnt '/etc/sudoers.d' "$script"; skel=false ;;
  esac
  has "    uid_attr_map = \"$format\"" "$script"
  has "    gid_attr_map = \"$format\"" "$script"
  has "    use_etc_skel = $skel" "$script"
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

# From here on the real run starts; it stops at a question, before any change.
systemctl() { case "$1" in show) echo process ;; is-active|is-failed) return 3 ;; esac; }
export -f systemctl
mkdir -p /run/systemd/system
KEY=/host/key-sshpw-nosudo.sh
no_run() { # answers script — a run that must stop, and leave the host alone
  snapshot > /tmp/before
  if printf '%b' "$1" | bash "$2" > /tmp/out 2>&1; then fail "a run answered '$1' went on"; fi
  has 'ERROR: stopped: nothing was changed'
  snapshot | diff /tmp/before - || fail 'a stopped run changed the host'
}

# Another AuthorizedKeysCommand that is in use now is named.
printf 'AuthorizedKeysCommand /usr/bin/true %%u\nAuthorizedKeysCommandUser nobody\n' > /etc/ssh/sshd_config.d/50-test.conf
bash "$KEY" --dry-run < /dev/null > /tmp/out 2>&1 || fail 'dry run with another AuthorizedKeysCommand'
has 'WARNING: this AuthorizedKeysCommand will no longer be used: /usr/bin/true %u'
rm /etc/ssh/sshd_config.d/50-test.conf
bash "$KEY" --dry-run < /dev/null > /tmp/out 2>&1 || fail 'dry run without another AuthorizedKeysCommand'
hasnt 'this AuthorizedKeysCommand will no longer be used'

# Emergency access, with this system's accounts and sudo.
no_access='No local account can become root if Kanidm does not work'
emergency() { # expected label
  bash "$KEY" --dry-run < /dev/null > /tmp/out 2>&1 || fail "$2"
  if [ -n "$1" ]; then
    if ! grep -qF "Local accounts that can become root without Kanidm: $1" /tmp/out; then
      { echo '--- accounts, keys and sudo'
        grep -E '^(root|admin1):' /etc/passwd /etc/shadow
        ls -la ~admin1/.ssh
        sshd -T | grep -i '^authorizedkeys'
        dpkg-query -W 'sudo*' openssh-server
        LC_ALL=C sudo -l -U admin1 < /dev/null; echo "sudo: $?"
      } >> /tmp/out 2>&1 || true
    fi
    has "Local accounts that can become root without Kanidm: $1" "$2"
    hasnt 'no local account can become root' "$2"
  else
    has 'WARNING: no local account can become root without Kanidm' "$2"
  fi
}
HASH=$(openssl passwd -6 test)
useradd --create-home --shell /bin/bash admin1
emergency '' 'neither a password nor sudo'
usermod -p "$HASH" admin1
emergency '' 'a password without sudo'
echo 'admin1 ALL=(ALL:ALL) /usr/bin/id' > /etc/sudoers.d/test
emergency '' 'sudo for one command'
no_run 'no\n' "$KEY"
has "$no_access"
no_run 'yes\nno\n' "$KEY"
comes_before "$no_access" 'Existing files will change as shown above. Continue?'
rm /etc/sudoers.d/test
usermod -aG sudo admin1
emergency 'admin1 (sudo)' 'the sudo group'
no_run 'no\n' "$KEY"
hasnt "$no_access"
has 'Existing files will change as shown above. Continue?'
snapshot > /tmp/before
bash "$KEY" --dry-run < /dev/null > /tmp/out 2>&1 || fail 'dry run with sudo'
snapshot | diff /tmp/before - || fail 'looking for sudo changed the host'
usermod -e 2020-01-01 admin1
emergency '' 'an expired account'
usermod -e '' -s /usr/sbin/nologin admin1
emergency '' 'an account without a shell'
usermod -s /bin/bash -L admin1
emergency '' 'a locked password'
echo 'admin1 ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/test
emergency '' 'no password and no key'
mkdir ~admin1/.ssh
echo 'ssh-ed25519 AAAA' > ~admin1/.ssh/authorized_keys
emergency 'admin1 (sudo)' 'an SSH key, and sudo without a password'
rm /etc/sudoers.d/test
emergency '' 'an SSH key, but sudo asks for a password'
usermod -p "$HASH" root
emergency 'root (password)' 'root with a password'
usermod -U admin1
emergency 'root (password), admin1 (sudo)' 'both'
usermod -L root
# Recent Ubuntu versions can use sudo-rs, another implementation.
if grep -q '^VERSION_ID="26' /etc/os-release; then
  apt-get install -y sudo-rs > /tmp/out 2>&1 || fail 'apt-get install sudo-rs'
  SUDO_RS=$(dpkg -L sudo-rs | grep -E '/sudo(-rs)?$' | while read -r file; do [ ! -f "$file" ] || echo "$file"; done | sort | head -n 1)
  "$SUDO_RS" --version > /tmp/out 2>&1 || fail "sudo-rs at '$SUDO_RS'"
  has 'sudo-rs'
  # shellcheck disable=SC2329 # exported, the scripts call it
  sudo() { "$SUDO_RS" "$@"; }
  export SUDO_RS
  export -f sudo
  emergency 'admin1 (sudo)' 'sudo-rs: the sudo group'
  usermod -L admin1
  emergency '' 'sudo-rs: a locked password'
  echo 'admin1 ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/test
  emergency 'admin1 (sudo)' 'sudo-rs: an SSH key, and sudo without a password'
  gpasswd -d admin1 sudo > /tmp/out
  usermod -U admin1
  echo 'admin1 ALL=(ALL:ALL) /usr/bin/id' > /etc/sudoers.d/test
  emergency '' 'sudo-rs: sudo for one command'
  rm /etc/sudoers.d/test
  unset -f sudo
fi
userdel --remove admin1 > /tmp/out 2>&1 || fail userdel
emergency '' 'root with a locked password'
usermod -p "$HASH" root

# The PAM profile of the real packages is the one the script's own is based on.
# shellcheck source=js/host-enroll.sh
(. "$KEY"; pam_profile_from_package) > /tmp/known-profile
curl -fsS "$(sed -n "s/^PPA_URL='\(.*\)'/\1/p" "$KEY")/kanidm_ppa.asc" -o /tmp/ppa.asc || fail 'the key of the repository'
CODENAME=$(sed -n 's/^VERSION_CODENAME=//p' /etc/os-release)
echo "deb [signed-by=/tmp/ppa.asc] https://kanidm.github.io/kanidm_ppa $CODENAME stable" \
  > /etc/apt/sources.list.d/test.list
apt-get update > /tmp/out 2>&1 || fail 'apt-get update with the Kanidm repository'
profiles=0
mkdir /tmp/packages
while read -r version; do
  (cd /tmp/packages && apt-get download "libpam-kanidm=$version") > /tmp/out 2>&1 || fail "download of libpam-kanidm $version"
  dpkg-deb -c /tmp/packages/*.deb >> /tmp/out
  dpkg-deb -x /tmp/packages/*.deb /tmp/packages/files
  cp /tmp/packages/files/usr/share/pam-configs/kanidm /tmp/profile || fail "no PAM profile in libpam-kanidm $version"
  diff /tmp/known-profile /tmp/profile || fail "the PAM profile of libpam-kanidm $version is not the known one"
  rm -r /tmp/packages/*
  profiles=$((profiles + 1))
done < <(apt-cache madison libpam-kanidm | awk -F'|' '{ gsub(/ /, "", $2); print $2 }' | sort -u)
[ "$profiles" -gt 0 ] || fail 'no libpam-kanidm in the repository'
PPA_LIST=/tmp/ppa.list
mv /etc/apt/sources.list.d/test.list "$PPA_LIST"

# A changed original is reported, before the questions and only in key mode.
notice='WARNING: the PAM profile in the Kanidm package has changed'
profile_path=/usr/share/pam-configs/kanidm
profile() { # changed|same script label
  bash "$2" --dry-run < /dev/null > /tmp/out 2>&1 || fail "$3"
  if [ "$1" = changed ]; then has "$notice" "$3"; has '+  required      pam_new.so' "$3"; else hasnt "$notice" "$3"; fi
}
cp /tmp/profile "$profile_path"
profile same "$KEY" 'the profile of the package, not diverted'
printf '  required      pam_new.so\n' >> "$profile_path"
profile changed "$KEY" 'a changed profile, not diverted'
mkdir -p /usr/share/kanidm-host-enroll
dpkg-divert --local --rename --divert /usr/share/kanidm-host-enroll/kanidm.pam-config --add "$profile_path" > /tmp/out
# shellcheck source=js/host-enroll.sh
(. "$KEY"; pam_profile_without_password) > /tmp/own-profile
cp /tmp/own-profile "$profile_path"
profile changed "$KEY" 'a changed profile, diverted'
has "unchanged: $profile_path"
profile same /host/password-sshpw-nosudo.sh 'password mode uses the profile of the package'
no_run 'no\n' "$KEY"
comes_before "$notice" 'Type "yes" to continue'
cp /tmp/profile /usr/share/kanidm-host-enroll/kanidm.pam-config
profile same "$KEY" 'the profile of the package, diverted'
rm "$profile_path"
dpkg-divert --local --rename --divert /usr/share/kanidm-host-enroll/kanidm.pam-config --remove "$profile_path" > /tmp/out
rm -r "$profile_path" /usr/share/kanidm-host-enroll

# Undoing a run that had turned Kanidm passwords off says so first.
saved=/var/backups/kanidm-host-enroll/test
enabled='WARNING: Kanidm passwords were enabled before that run'
mkdir -p "$saved/files/etc/pam.d"
echo 'auth [success=1 default=ignore] pam_kanidm.so use_first_pass' > "$saved/files/etc/pam.d/common-auth"
if bash "$KEY" --rollback <<< no > /tmp/out 2>&1; then fail 'an undo answered no went on'; fi
comes_before "$enabled" 'Type "yes" to continue'
[ -d "$saved" ] || fail 'an undo answered no removed the backup'
printf '# auth pam_kanidm.so\nauth required pam_unix.so\naccount required pam_kanidm.so\n' > "$saved/files/etc/pam.d/common-auth"
if bash "$KEY" --rollback <<< no > /tmp/out 2>&1; then fail 'an undo answered no went on'; fi
has 'Type "yes" to continue'
hasnt "$enabled"
rm -r /var/backups/kanidm-host-enroll

# Options of an existing configuration that the new one does not have.
lost() { sed -n '/^== Options that will be lost/,/^The backup keeps/p' /tmp/out | sed -n 's/^    //p'; }
mkdir -p /etc/kanidm
cat > /etc/kanidm/unixd <<'EOF'
version = '2'
default_shell = "/bin/zsh" # hsm_pin_path = "/no"
home_attr = "uuid"
uid_attr_map = "spn"
gid_attr_map = "spn"
use_etc_skel = true
"hsm_type" = 'tpm # x' # comment
# selinux = false
  home_prefix="/home/\"[a/"
[kanidm]
pam_allowed_login_groups = [
  "one", # [
  "two",
]
conn_timeout = 5
[[kanidm.map_group]]
local = "docker"
with = "admins"
[[ kanidm.map_group ]]
local = "adm"
with = "ops"
EOF
cat > /tmp/expected <<'EOF'
hsm_type = 'tpm # x'
home_prefix = "/home/\"[a/"
kanidm.conn_timeout = 5
kanidm.map_group.local = "docker"
kanidm.map_group.with = "admins"
kanidm.map_group.local = "adm"
kanidm.map_group.with = "ops"
EOF
no_run 'no\n' "$KEY"
lost | diff /tmp/expected - || fail 'lost options'
comes_before 'Options that will be lost' 'Type "yes" to continue'
hasnt 'Names and home directories that will change'
printf 'pam_allowed_login_groups = ["a"]\r\nallow_local_account_override = [\r\n  "b",\r\n  "c"\r\n]\r\n' > /etc/kanidm/unixd
bash "$KEY" --dry-run < /dev/null > /tmp/out 2>&1 || fail 'dry run with an old configuration'
[ "$(lost)" = 'allow_local_account_override = [ "b", "c" ]' ] || fail "old configuration: $(lost)"
printf 'version = "2"\n[kanidm]\npam_allowed_login_groups = ["a"]\n' > /etc/kanidm/unixd
bash "$KEY" --dry-run < /dev/null > /tmp/out 2>&1 || fail 'dry run with managed options only'
hasnt 'Options that will be lost'

# Names and home directories that change on a host in use, compared with what
# kanidm-unixd really used: a missing or wrong value is the default.
renamed() { sed -n '/^== Names and home directories that will change/,/^== /p' /tmp/out | sed -n 's/^    //p'; }
changes() { # script old-configuration expected
  printf '%b' "$2" > /etc/kanidm/unixd
  bash "$1" --dry-run < /dev/null > /tmp/out 2>&1 || fail "dry run on: $2"
  [ "$(renamed)" = "$3" ] || fail "$2 with $1: got '$(renamed)'"
}
OTHER=/host/key-nosshpw-nosudo.sh # name, uuid, name
changes "$KEY" 'version = "2"\n' ''
changes "$KEY" 'uid_attr_map = "SPN"\nhome_alias = "x"\nhome_attr = ""\n' ''
changes "$KEY" '[kanidm]\nuid_attr_map = "name"\n' ''
changes "$OTHER" "uid_attr_map = 'name'\ngid_attr_map = \"name\" # spn\nhome_alias = \"name\"\n" ''
changes "$KEY" 'uid_attr_map = "name"\n' 'user names (uid_attr_map): name -> spn'
changes "$KEY" 'gid_attr_map = "name"\n' 'group names (gid_attr_map): name -> spn'
changes "$KEY" 'home_attr = "name"\n' 'home directory name (home_attr): name -> uuid'
has 'Existing home directories are not renamed or moved'
hasnt 'AllowGroups'
changes "$KEY" 'home_alias = "none"\n' 'home directory link (home_alias): none -> spn'
has 'Old links are not removed'
changes "$OTHER" 'version = "2"\n' 'user names (uid_attr_map): spn -> name
group names (gid_attr_map): spn -> name
home directory link (home_alias): spn -> name'
has 'AllowGroups'
no_run 'no\n' "$OTHER"
comes_before 'Names and home directories that will change' 'Type "yes" to continue'
# An undo can change them as well.
mkdir -p "$saved/files/etc/kanidm"
printf 'uid_attr_map = "name"\n' > "$saved/files/etc/kanidm/unixd"
if bash "$KEY" --rollback <<< no > /tmp/out 2>&1; then fail 'an undo answered no went on'; fi
comes_before 'user names (uid_attr_map): spn -> name' 'Type "yes" to continue'
cp /etc/kanidm/unixd "$saved/files/etc/kanidm/unixd"
if bash "$KEY" --rollback <<< no > /tmp/out 2>&1; then fail 'an undo answered no went on'; fi
hasnt 'Names and home directories that will change'
rm -r /var/backups/kanidm-host-enroll
rm -r /etc/kanidm
rmdir /run/systemd/system
unset -f systemctl

# /run/sshd, which sshd -t needs: whole runs, with a systemctl that answers for
# the units. UNITS holds the active ones; "broken" stands for no clear answer.
# shellcheck disable=SC2329 # exported, the scripts call it
systemctl() {
  local unit code=3 quiet=''
  case "$1" in show) echo "${KILL_MODE:-process}"; return 0 ;; is-failed) return 1 ;; is-active) ;; *) return 0 ;; esac
  shift
  if [ "$1" = --quiet ]; then quiet=yes; shift; fi
  [ -z "${FILL:-}" ] || : > /run/sshd/used
  if [ "${UNITS:-}" = broken ]; then echo 'Failed to connect to bus' >&2; return 1; fi
  for unit in "$@"; do
    case " ${UNITS:-} " in
      *" $unit "*) [ -n "$quiet" ] || echo active; code=0 ;;
      *) [ -n "$quiet" ] || echo inactive ;;
    esac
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
# A restart that would close the open SSH sessions is refused before any change.
UNITS='ssh.service ssh.socket'
export KILL_MODE=control-group
stop_run no
[ "$CODE" -eq 1 ] || fail "KillMode=control-group: exit code $CODE"
has 'that would close the open'
hasnt 'Type "yes"' 'a refused run'
UNITS=ssh.service
stop_run no
has 'ERROR: stopped: nothing was changed' 'without ssh.socket KillMode does not matter'
unset KILL_MODE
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

# The real kanidm-unixd reads every generated configuration as intended.
cp "$PPA_LIST" /etc/apt/sources.list.d/test.list
apt-get update > /tmp/out 2>&1 || fail 'apt-get update with the Kanidm repository'
minor=${KANIDM%.*}
version=$(apt-cache madison kanidm-unixd | awk -F'|' '{ gsub(/ /, "", $2); print $2 }' | grep "^${minor//./\\.}\\." | sort -V | tail -n 1)
apt-get install -y "kanidm-unixd=$version" "libpam-kanidm=$version" "libnss-kanidm=$version" > /tmp/out 2>&1 \
  || fail "installation of kanidm-unixd $version"
effective() { has "$1" "kanidm-unixd $version with $config"; }
printf 'uri = "https://idm.example.com"\n' > /tmp/client-config
# The configuration goes to stderr, the warnings to stdout.
configs=0
for config in /tmp/unixd-*; do
  runuser -u nobody -- kanidm_unixd --unixd-config "$config" --client-config /tmp/client-config --configtest > /tmp/log 2> /tmp/out \
    || { cat /tmp/log >> /tmp/out; fail "kanidm-unixd $version refuses $config"; }
  case "$config" in
    *-nosshpw-nosudo) effective 'uid_attr_map: Name'; effective 'gid_attr_map: Name'; effective 'home_attr: UUID'; effective 'home_alias: Name' ;;
    *-nosshpw-sudo) effective 'uid_attr_map: Name'; effective 'gid_attr_map: Name'; effective 'home_attr: Name'; effective 'home_alias: UUID' ;;
    *-sshpw-nosudo) effective 'uid_attr_map: SPN'; effective 'gid_attr_map: SPN'; effective 'home_attr: UUID'; effective 'home_alias: SPN' ;;
    *-sshpw-sudo) effective 'uid_attr_map: SPN'; effective 'gid_attr_map: SPN'; effective 'home_attr: Name'; effective 'home_alias: unset' ;;
    *) fail "unexpected configuration $config" ;;
  esac
  configs=$((configs + 1))
done
[ "$configs" -eq 8 ] || fail "8 configurations expected, $configs found"

printf '%s dry runs completed against Kanidm %s; numbers, emergency access, PAM profile of %s real packages, undo warning, lost options, changed names, configuration read by the real kanidm-unixd, /run/sshd, version, name order, package choice and apt pins passed\n' "$count" "$KANIDM" "$profiles"
