#!/usr/bin/env bash
#
# integration.sh — brings up a REAL Kanidm container on localhost and
# verifies the operations Shenasa performs: person/group creation,
# membership, RBAC role grants, POSIX extension, SSH public keys, service
# accounts, the shape of GET /v1/domain, and the OAuth2 client + OIDC
# discovery the SSO flow relies on.
#
# Finally it tries the "Enroll a host" scripts in containers of every supported
# distribution (test/host-enroll.sh), and runs one for real, in containers that
# boot systemd (test/host-systemd.sh). These need access to the internet.
#
# Requires: docker, openssl, curl, jq, ssh-keygen, node.
# Everything happens against the live server; there are no mocks.
#
set -euo pipefail

NAME=${SHENASA_IT_CONTAINER:-shenasa-it-kanidm}
PORT=${SHENASA_IT_PORT:-18443}
IMAGE=${SHENASA_IT_IMAGE:-kanidm/server:1.12.4}   # pinned — never the drifting :latest dev channel
ORIGIN="https://localhost:$PORT"
WORK=$(mktemp -d)

log() { printf '[integration] %s\n' "$*"; }
die() { printf '[integration] ERROR: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "missing dependency: $1"; }
need docker
need openssl
need curl
need jq
need ssh-keygen
need node

cleanup() {
  docker ps -aq --filter "name=^$NAME" | xargs -r docker rm -f >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# --- 1. Local CA + cert for localhost -----------------------------------------
log "generating local CA and localhost certificate…"
openssl req -x509 -newkey rsa:4096 -sha256 -days 2 -nodes \
  -subj "/CN=Shenasa integration CA" \
  -keyout "$WORK/ca-key.pem" -out "$WORK/ca.pem" >/dev/null 2>&1
openssl req -newkey rsa:4096 -nodes -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  -keyout "$WORK/key.pem" -out "$WORK/server.csr" >/dev/null 2>&1
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' \
  > "$WORK/server.ext"
openssl x509 -req -sha256 -days 1 -in "$WORK/server.csr" \
  -CA "$WORK/ca.pem" -CAkey "$WORK/ca-key.pem" -CAcreateserial \
  -extfile "$WORK/server.ext" -out "$WORK/server.pem" >/dev/null 2>&1
cat "$WORK/server.pem" "$WORK/ca.pem" > "$WORK/chain.pem"

cat > "$WORK/server.toml" <<EOF
bindaddress = "0.0.0.0:8443"
domain = "localhost"
origin = "https://localhost:8443"
db_path = "/data/kanidm.db"
tls_chain = "/data/chain.pem"
tls_key = "/data/key.pem"
log_level = "info"
EOF

# --- 2. Start a real Kanidm ----------------------------------------------------
log "starting $IMAGE as $NAME on port $PORT…"
docker run -d --name "$NAME" \
  -p "$PORT:8443" \
  -v "$WORK/server.toml:/data/server.toml:ro" \
  -v "$WORK/chain.pem:/data/chain.pem:ro" \
  -v "$WORK/key.pem:/data/key.pem:ro" \
  "$IMAGE" >/dev/null

log "waiting for readiness…"
TRIES=0
until curl -fsS --cacert "$WORK/ca.pem" -o /dev/null "$ORIGIN/" 2>/dev/null || [ $TRIES -ge 90 ]; do
  TRIES=$((TRIES + 1))
  sleep 2
done
[ $TRIES -lt 90 ] || { docker logs "$NAME" >&2 || true; die "server did not become ready"; }
VERSION=$(curl -fsS --cacert "$WORK/ca.pem" -D - -o /dev/null "$ORIGIN/" \
  | tr -d '\r' | sed -n 's/^[Xx]-[Kk][Aa][Nn][Ii][Dd][Mm]-[Vv][Ee][Rr][Ss][Ii][Oo][Nn]: *//p' | head -n1)
[ -n "$VERSION" ] || die "no X-KANIDM-VERSION response header"
log "server is ready (Kanidm $VERSION)."

# --- 3. Recover + REST login ------------------------------------------------------
auth_step() {
  curl -fsS --cacert "$WORK/ca.pem" -c "$JAR" -b "$JAR" \
    -H 'Content-Type: application/json' -H 'Accept: application/json' \
    -X POST "$ORIGIN/v1/auth" -d "$1"
}

# Recovers a built-in account and signs in over /v1/auth. Sets TOKEN and uses
# the cookie jar JAR; a caller that declares both `local` keeps the session
# to itself.
login() { # account
  local out pw resp
  log "recovering $1…"
  out=$(docker exec -i "$NAME" kanidmd recover-account "$1" 2>&1) || {
    printf '%s\n' "$out" >&2
    die "recover-account $1 failed"
  }
  pw=$(printf '%s\n' "$out" | sed -n 's/.*new_password: "\([^"]*\)".*/\1/p' | head -n1)
  [ -n "$pw" ] || { printf '%s\n' "$out" >&2; die "could not parse new password"; }
  log "logging in as $1 over /v1/auth…"
  auth_step "$(jq -nc --arg u "$1" '{step:{init:$u}}')" >/dev/null || die "auth init failed"
  auth_step '{"step":{"begin":"password"}}' >/dev/null || die "auth begin failed"
  resp=$(auth_step "$(jq -nc --arg pw "$pw" '{step:{cred:{password:$pw}}}')") || die "auth cred failed"
  TOKEN=$(printf '%s' "$resp" | jq -r '.state.success // .token // .jwt // empty')
  [ -n "$TOKEN" ] || { printf '%s\n' "$resp" >&2; die "no session token"; }
  log "authenticated as $1."
}

JAR="$WORK/cookies.txt"
TOKEN=
login idm_admin

api() { # method path [json]
  local method=$1 path=$2 body=${3:-}
  if [ -n "$body" ]; then
    curl -fsS --cacert "$WORK/ca.pem" -H "Authorization: Bearer $TOKEN" -c "$JAR" -b "$JAR" \
      -H 'Content-Type: application/json' -H 'Accept: application/json' \
      -X "$method" "$ORIGIN$path" -d "$body"
  else
    curl -fsS --cacert "$WORK/ca.pem" -H "Authorization: Bearer $TOKEN" -c "$JAR" -b "$JAR" \
      -H 'Accept: application/json' -X "$method" "$ORIGIN$path"
  fi
}

# --- 4. Read-back checks ----------------------------------------------------------
# Each one re-reads the entry. The uuid guard keeps the negative checks honest:
# a missing entry (JSON null) must not count as "value absent".
has_value() { # path attr value
  api GET "$1" | jq -e --arg a "$2" --arg v "$3" \
    '.attrs.uuid[0] != null and ((.attrs[$a] // []) | index($v) != null)' >/dev/null
}
lacks_value() { # path attr value
  api GET "$1" | jq -e --arg a "$2" --arg v "$3" \
    '.attrs.uuid[0] != null and ((.attrs[$a] // []) | index($v) == null)' >/dev/null
}
lacks_attr() { # path attr
  api GET "$1" | jq -e --arg a "$2" \
    '.attrs.uuid[0] != null and ((.attrs[$a] // []) | length == 0)' >/dev/null
}
has_gid() { # path — any numeric gidnumber
  api GET "$1" | jq -e '(.attrs.gidnumber[0] // "") | test("^[0-9]+$")' >/dev/null
}
urlenc() { jq -rn --arg s "$1" '$s | @uri'; }   # same escaping as encodeURIComponent for "/"

# --- 5. Person / group / membership / RBAC ---------------------------------------
PERSON=it_user_$$
GROUP=it_group_$$
log "creating person $PERSON…"
api POST /v1/person "$(jq -nc --arg n "$PERSON" '{attrs:{name:[$n], displayname:["IT User"], mail:["it@localhost"]}}')" >/dev/null \
  || die "create person failed"
api GET "/v1/person/$PERSON" | jq -e --arg n "$PERSON" '.attrs.name[0] == $n' >/dev/null \
  || die "verify person failed"
log "person verified."

log "creating group $GROUP…"
# Groups have no writable displayname (dl14/dl15 idm_acp_group_manage
# create attrs); this payload mirrors exactly what the Shenasa UI sends.
api POST /v1/group "$(jq -nc --arg n "$GROUP" '{attrs:{name:[$n]}}')" >/dev/null \
  || die "create group failed"

log "adding membership ($PERSON in $GROUP)…"
api POST "/v1/group/$GROUP/_attr/member" "$(jq -nc --arg m "$PERSON@localhost" '[$m]')" >/dev/null \
  || api POST "/v1/group/$GROUP/_attr/member" "$(jq -nc --arg m "$PERSON" '[$m]')" >/dev/null \
  || die "add member failed"
api GET "/v1/group/$GROUP" | jq -e --arg m "$PERSON" \
  '([.attrs.member[]? | split("@")[0]] | index($m)) != null' >/dev/null \
  || die "verify membership failed"
log "membership verified."

# --- 5b. v1.3 flows: batched membership, expiry PATCH (incl. purge), cred status
PERSON2=it_user2_$$
log "creating second person $PERSON2 for v1.3 batch checks…"
api POST /v1/person "$(jq -nc --arg n "$PERSON2" '{attrs:{name:[$n], displayname:["IT User Two"]}}')" >/dev/null \
  || die "create second person failed"

log "batched membership add (ONE POST, two members — Shenasa bulk add-to-group)…"
api POST "/v1/group/$GROUP/_attr/member" "$(jq -nc --arg a "$PERSON@localhost" --arg b "$PERSON2@localhost" '[$a,$b]')" >/dev/null \
  || api POST "/v1/group/$GROUP/_attr/member" "$(jq -nc --arg a "$PERSON" --arg b "$PERSON2" '[$a,$b]')" >/dev/null \
  || die "batched member add failed"
api GET "/v1/group/$GROUP" | jq -e --arg m "$PERSON2" \
  '([.attrs.member[]? | split("@")[0]] | index($m)) != null' >/dev/null \
  || die "verify batched membership failed"

log "setting account expiry via PATCH (Shenasa bulk set-expiry)…"
api PATCH "/v1/person/$PERSON2" "$(jq -nc '{attrs:{account_expire:["2030-01-01T00:00:00Z"]}}')" >/dev/null \
  || die "set expiry failed"
api GET "/v1/person/$PERSON2" | jq -e \
  '(.attrs.account_expire[0] // "") | startswith("2030-01-01")' >/dev/null \
  || die "verify expiry failed"

log "clearing expiry via purge (EMPTY ARRAY — ModifyList::from_patch)…"
api PATCH "/v1/person/$PERSON2" "$(jq -nc '{attrs:{account_expire:[]}}')" >/dev/null \
  || die "clear expiry failed"
api GET "/v1/person/$PERSON2" | jq -e \
  '((.attrs.account_expire // []) | length) == 0' >/dev/null \
  || die "verify purge failed"

log "reading credential status (Shenasa creds card / adoption report)…"
api GET "/v1/person/$PERSON2/_credential/_status" | jq -e 'has("creds")' >/dev/null \
  || die "credential status read failed"
log "v1.3 batch flows verified."

log "granting RBAC role (idm_service_desk membership)…"
api POST "/v1/group/idm_service_desk/_attr/member" "$(jq -nc --arg m "$PERSON@localhost" '[$m]')" >/dev/null \
  || api POST "/v1/group/idm_service_desk/_attr/member" "$(jq -nc --arg m "$PERSON" '[$m]')" >/dev/null \
  || die "role grant failed"
api GET "/v1/group/idm_service_desk" | jq -e --arg m "$PERSON" \
  '([.attrs.member[]? | split("@")[0]] | index($m)) != null' >/dev/null \
  || die "verify role grant failed"
log "RBAC grant verified."

# --- 5c. Service accounts: create + group membership -------------------------------
SVC=it_svc_$$
log "creating service account $SVC…"
api POST /v1/service_account "$(jq -nc --arg n "$SVC" \
  '{attrs:{name:[$n], displayname:["IT Service"], entry_managed_by:["idm_admins"]}}')" >/dev/null \
  || die "create service account failed"
has_value "/v1/service_account/$SVC" name "$SVC" || die "verify service account failed"
# Kanidm 1.10 and 1.11 return the manager as "name@domain", 1.12 as the bare
# UUID of the group. Each line must return exactly its own form, and the UUID
# must be the one in the group list, which is where the UI looks up the name.
MANAGER_UUID=$(api GET /v1/group \
  | jq -er '.[] | select(.attrs.name[0] == "idm_admins") | .attrs.uuid[0]') \
  || die "idm_admins is not in the group list"
case "$VERSION" in
  1.10.*|1.11.*) MANAGER=idm_admins@localhost ;;
  *) MANAGER=$MANAGER_UUID ;;
esac
has_value "/v1/service_account/$SVC" entry_managed_by "$MANAGER" \
  || die "verify service account manager failed (expected $MANAGER)"
# The group form sends back what it shows: a name, or the UUID when the name
# is not readable. Both must store the same manager.
for sent in idm_admins "$MANAGER_UUID"; do
  api PATCH "/v1/group/$GROUP" "$(jq -nc --arg m "$sent" \
    '{attrs:{description:["managed by " + $m], entry_managed_by:[$m]}}')" >/dev/null \
    || die "set group manager to $sent failed"
  has_value "/v1/group/$GROUP" description "managed by $sent" || die "verify group description failed"
  has_value "/v1/group/$GROUP" entry_managed_by "$MANAGER" || die "verify group manager $sent failed"
done

log "service account as a member of $GROUP…"
api POST "/v1/group/$GROUP/_attr/member" "$(jq -nc --arg m "$SVC@localhost" '[$m]')" >/dev/null \
  || die "add service account member failed"
has_value "/v1/group/$GROUP" member "$SVC@localhost" || die "verify service account membership failed"
api DELETE "/v1/group/$GROUP/_attr/member" "$(jq -nc --arg m "$SVC@localhost" '[$m]')" >/dev/null \
  || die "remove service account member failed"
lacks_value "/v1/group/$GROUP" member "$SVC@localhost" || die "service account is still a member"
has_value "/v1/group/$GROUP" member "$PERSON@localhost" || die "removing one member dropped the others"
log "service account membership verified."

# --- 5d. POSIX extension ------------------------------------------------------------
# Same bodies as the UI, which sends only the fields that change: {} on first
# enable (the server derives a gidnumber), then gidnumber + shell, then shell.
check_account_unix() { # path gid
  lacks_value "$1" class posixaccount || die "$1 is already a POSIX account"
  api POST "$1/_unix" '{}' >/dev/null || die "enable POSIX failed on $1"
  has_value "$1" class posixaccount || die "verify posixaccount class failed on $1"
  has_gid "$1" || die "the server derived no gidnumber on $1"
  api POST "$1/_unix" "$(jq -nc --argjson g "$2" '{gidnumber:$g, shell:"/bin/bash"}')" >/dev/null \
    || die "set gidnumber and shell failed on $1"
  has_value "$1" gidnumber "$2" || die "verify gidnumber failed on $1"
  has_value "$1" loginshell /bin/bash || die "verify login shell failed on $1"
  api POST "$1/_unix" '{"shell":"/bin/zsh"}' >/dev/null || die "change shell failed on $1"
  has_value "$1" loginshell /bin/zsh || die "verify changed login shell failed on $1"
  lacks_value "$1" loginshell /bin/bash || die "the old login shell is still set on $1"
  has_value "$1" gidnumber "$2" || die "changing the shell altered the gidnumber on $1"
  # The UI does not do this yet (docs/ROADMAP.md, 1.5.0): the generic
  # attribute route clears the shell. Nothing else may change.
  api DELETE "$1/_attr/loginshell" >/dev/null || die "clear login shell failed on $1"
  lacks_attr "$1" loginshell || die "the login shell is still set on $1"
  has_value "$1" class posixaccount || die "clearing the shell removed the posixaccount class on $1"
  has_value "$1" gidnumber "$2" || die "clearing the shell altered the gidnumber on $1"
  log "login shell cleared on $1; class and gidnumber kept."
}
log "POSIX extension on a person…"
check_account_unix "/v1/person/$PERSON" 20001
log "POSIX extension on a service account…"
check_account_unix "/v1/service_account/$SVC" 20002

log "POSIX extension on a group…"
lacks_value "/v1/group/$GROUP" class posixgroup || die "group is already a POSIX group"
api POST "/v1/group/$GROUP/_unix" '{}' >/dev/null || die "enable POSIX on group failed"
has_value "/v1/group/$GROUP" class posixgroup || die "verify posixgroup class failed"
has_gid "/v1/group/$GROUP" || die "the server derived no gidnumber on the group"
api POST "/v1/group/$GROUP/_unix" '{"gidnumber":20003}' >/dev/null || die "set group gidnumber failed"
has_value "/v1/group/$GROUP" gidnumber 20003 || die "verify group gidnumber failed"
log "POSIX extension verified."

# --- 5e. SSH public keys -------------------------------------------------------------
# The entry lists keys as "tag: key". The UI refuses "/" in new tags, but it
# must be able to remove such tags when they were created elsewhere.
ssh-keygen -q -t ed25519 -N '' -C 'it@laptop' -f "$WORK/ssh_a"
ssh-keygen -q -t ed25519 -N '' -C 'it@backup' -f "$WORK/ssh_b"
KEY_A=$(cat "$WORK/ssh_a.pub")
KEY_B=$(cat "$WORK/ssh_b.pub")
check_ssh_keys() { # path
  local slash='site-a/laptop' plain='backup'
  lacks_attr "$1" ssh_publickey || die "$1 already has SSH keys"
  api POST "$1/_ssh_pubkeys" "$(jq -nc --arg t "$slash" --arg k "$KEY_A" '[$t,$k]')" >/dev/null \
    || die "add SSH key with a slash in the tag failed on $1"
  has_value "$1" ssh_publickey "$slash: $KEY_A" || die "verify SSH key '$slash' failed on $1"
  api POST "$1/_ssh_pubkeys" "$(jq -nc --arg t "$plain" --arg k "$KEY_B" '[$t,$k]')" >/dev/null \
    || die "add SSH key failed on $1"
  has_value "$1" ssh_publickey "$plain: $KEY_B" || die "verify SSH key '$plain' failed on $1"
  api DELETE "$1/_ssh_pubkeys/$(urlenc "$slash")" >/dev/null \
    || die "remove SSH key with a slash in the tag failed on $1"
  lacks_value "$1" ssh_publickey "$slash: $KEY_A" || die "SSH key '$slash' is still there on $1"
  has_value "$1" ssh_publickey "$plain: $KEY_B" || die "removing one SSH key dropped the other on $1"
  api DELETE "$1/_ssh_pubkeys/$(urlenc "$plain")" >/dev/null || die "remove SSH key failed on $1"
  lacks_attr "$1" ssh_publickey || die "SSH key '$plain' is still there on $1"
}
log "SSH public keys on a person…"
check_ssh_keys "/v1/person/$PERSON"
log "SSH public keys on a service account…"
check_ssh_keys "/v1/service_account/$SVC"
log "SSH public keys verified."

# --- 5f. GET /v1/domain ---------------------------------------------------------------
# Always a LIST, never a bare entry: one entry for domain_admins (the built-in
# admin account), a list without the entry's data for everybody else.
log "shape of GET /v1/domain without domain rights…"
api GET /v1/domain | jq -e 'type == "array"' >/dev/null || die "/v1/domain is not a list for idm_admin"
check_domain_as_admin() {
  local JAR="$WORK/admin-cookies.txt" TOKEN=
  login admin
  api GET /v1/domain | jq -e 'type == "array" and length == 1
    and .[0].attrs.name[0] == "domain_local"
    and .[0].attrs.domain_name[0] == "localhost"' >/dev/null \
    || die "/v1/domain is not a list with the one domain entry"
}
log "shape of GET /v1/domain for domain_admins…"
check_domain_as_admin
log "domain response shape verified."

# --- 6. OAuth2 client + discovery (the Shenasa SSO prerequisites) -----------------
CLIENT=it_shenasa_client
log "creating public OAuth2 client $CLIENT…"
# Create envelope verified against libs/client/src/oauth.rs
# (idm_oauth2_rs_public_create): name + displayname +
# oauth2_rs_origin_landing + oauth2_strict_redirect_uri — the internal
# "oauth2 rs name" class attr is NOT accepted on create.
STATUS=$(curl -sS --cacert "$WORK/ca.pem" -o "$WORK/client.json" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN" -c "$JAR" -b "$JAR" \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -X POST "$ORIGIN/v1/oauth2/_public" -d "$(jq -nc --arg id "$CLIENT" \
  '{attrs:{name:[$id], displayname:["IT Shenasa"],
           oauth2_rs_origin_landing:["https://localhost/"],
           oauth2_strict_redirect_uri:["true"]}}')")
if [ "$STATUS" != "200" ] && [ "$STATUS" != "201" ]; then
  cat "$WORK/client.json" >&2 || true
  die "public OAuth2 client create failed (HTTP $STATUS)"
fi
api PATCH "/v1/oauth2/$CLIENT" "$(jq -nc \
  '{attrs:{oauth2_rs_origin:["https://localhost"]}}')" >/dev/null \
  || die "client origin configure failed"
# Scope maps go through the dedicated endpoint (bare JSON array of scope
# strings) — writing the raw serialized oauth2_rs_scope_map attr is not a
# supported client path.
api POST "/v1/oauth2/$CLIENT/_scopemap/idm_service_desk@localhost" \
  '["openid","profile","email","groups"]' >/dev/null \
  || die "scope map grant failed"

# --- 6b. Basic (confidential) client + generated secret ----------------------
# POST /v1/oauth2/_basic takes the SAME attrs as _public (name, displayname,
# landing, strict). The secret is NEVER sent; Kanidm generates it and
# GET /v1/oauth2/{id}/_basic_secret returns it as a JSON string.
BASIC=it_basic_client
log "creating basic OAuth2 client $BASIC…"
STATUS=$(curl -sS --cacert "$WORK/ca.pem" -o "$WORK/basic.json" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN" -c "$JAR" -b "$JAR" \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -X POST "$ORIGIN/v1/oauth2/_basic" -d "$(jq -nc --arg id "$BASIC" \
  '{attrs:{name:[$id], displayname:["IT Basic"],
           oauth2_rs_origin_landing:["https://localhost/app"],
           oauth2_strict_redirect_uri:["true"]}}')")
if [ "$STATUS" != "200" ] && [ "$STATUS" != "201" ]; then
  cat "$WORK/basic.json" >&2 || true
  die "basic OAuth2 client create failed (HTTP $STATUS)"
fi
log "reading generated basic secret (GET /v1/oauth2/{id}/_basic_secret)…"
SECRET=$(api GET "/v1/oauth2/$BASIC/_basic_secret") || die "GET _basic_secret failed"
SECRET_VAL=$(printf '%s' "$SECRET" | jq -r 'if type == "string" then . elif . == null then "" else tostring end')
[ -n "$SECRET_VAL" ] && [ "$SECRET_VAL" != "null" ] || {
  printf '%s\n' "$SECRET" >&2
  die "basic secret was empty — Kanidm should generate one on _basic create"
}
api PATCH "/v1/oauth2/$BASIC" "$(jq -nc \
  '{attrs:{oauth2_rs_origin:["https://localhost/app"]}}')" >/dev/null \
  || die "basic client origin configure failed"
api GET "/v1/oauth2/$BASIC" | jq -e \
  '(.attrs.class // []) | index("oauth2_resource_server_basic") != null' >/dev/null \
  || die "basic client class missing oauth2_resource_server_basic"
api DELETE "/v1/oauth2/$BASIC" >/dev/null \
  || die "basic client delete failed"
log "basic client create + secret + origin + delete verified."

log "checking OIDC discovery at the origin root (never /v1)…"
DOC=$(curl -fsS --cacert "$WORK/ca.pem" "$ORIGIN/oauth2/openid/$CLIENT/.well-known/openid-configuration") \
  || die "discovery doc missing"
printf '%s' "$DOC" | jq -e '.authorization_endpoint | test("^https://[^/]+/ui/oauth2")' >/dev/null \
  || die "authorization_endpoint is not the /ui/oauth2 entry point at the origin root"

# --- 7. "Enroll a host" scripts, as dry runs --------------------------------------
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
GROUP_UUID=$(api GET "/v1/group/$GROUP" | jq -r '.attrs.uuid[0]')
node "$ROOT/test/host-script-variants.js" "$WORK/host" "$ORIGIN" "$GROUP_UUID" "$GROUP" 20003
host_test() { # image command...
  docker run --rm --network host -e "KANIDM=$VERSION" -e USED_GID=20001 -e USED_GROUP=20003 \
    -v "$WORK/host:/host:ro" -v "$WORK/ca.pem:/ca.pem:ro" \
    -v "$ROOT/test/host-enroll.sh:/test.sh:ro" "$@"
}
log "host scripts: an unsupported system is refused…"
if host_test ubuntu:22.04 bash /host/key-sshpw-nosudo.sh --dry-run > "$WORK/out" 2>&1; then
  die "the host script accepted Ubuntu 22.04"
fi
grep -q 'unsupported system: ubuntu jammy' "$WORK/out" || { cat "$WORK/out" >&2; die "unexpected refusal"; }
HOSTS=(debian:12 debian:13 ubuntu:24.04 ubuntu:26.04 ubuntu:26.10)
PIDS=()
for image in "${HOSTS[@]}"; do
  host_test "$image" bash /test.sh > "$WORK/host-${image/:/-}.log" 2>&1 &
  PIDS+=("$!")
done
HOSTS_FAILED=0
for i in "${!HOSTS[@]}"; do
  if wait "${PIDS[$i]}"; then
    log "host scripts on ${HOSTS[$i]}: $(tail -n 1 "$WORK/host-${HOSTS[$i]/:/-}.log")"
  else
    HOSTS_FAILED=1
    log "host scripts on ${HOSTS[$i]} FAILED:"
    cat "$WORK/host-${HOSTS[$i]/:/-}.log" >&2
  fi
done

# --- 8. A "Enroll a host" script for real, with systemd -----------------------------
# With and without ssh.socket: when it is active the port belongs to systemd,
# and the SSH server cannot take it again after a reload.
if [[ $VERSION != 1.10.* ]]; then
  api POST "/v1/person/$PERSON/_ssh_pubkeys" "$(jq -nc --arg k "$KEY_A" '["host",$k]')" >/dev/null || die "SSH key for the host test"
  has_value "/v1/group/$GROUP" member "$PERSON@localhost" || die "$PERSON is not in the login group"
  KANIDM_IP=$(docker inspect -f '{{.NetworkSettings.IPAddress}}' "$NAME")
  [ -n "$KANIDM_IP" ] || KANIDM_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$NAME")
  systemd_test() { # image mode
    local tag=${1/:/-} box
    box="$NAME-${1/:/-}-$2"
    docker run -d --name "$box" --privileged --cgroupns private --tmpfs /run --tmpfs /run/lock \
      -v "$WORK/host:/host:ro" -v "$WORK/ca.pem:/ca.pem:ro" -v "$WORK/ssh_a:/ssh_key:ro" \
      -v "$ROOT/test/host-systemd.sh:/test.sh:ro" "kanidash-it-$tag" >/dev/null || return 1
    timeout 600 docker exec -e "PERSON=$PERSON" -e "KANIDM_IP=$KANIDM_IP" "$box" bash /test.sh "$2"
  }
  RUNS=()
  PIDS=()
  for image in debian:13 ubuntu:24.04; do
    log "building $image with systemd…"
    docker build -q -t "kanidash-it-${image/:/-}" - >/dev/null <<EOF || die "cannot build $image with systemd"
FROM $image
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
  systemd systemd-sysv dbus libpam-systemd ca-certificates curl gpg openssh-server openssh-client \\
  libpam-runtime sudo diffutils socat && rm -f /usr/sbin/policy-rc.d
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
EOF
    for mode in socket service; do
      systemd_test "$image" "$mode" > "$WORK/systemd-${image/:/-}-$mode.log" 2>&1 &
      PIDS+=("$!")
      RUNS+=("${image/:/-}-$mode")
    done
  done
  for i in "${!RUNS[@]}"; do
    if wait "${PIDS[$i]}"; then
      log "with systemd, ${RUNS[$i]}: $(tail -n 1 "$WORK/systemd-${RUNS[$i]}.log")"
    else
      HOSTS_FAILED=1
      log "with systemd, ${RUNS[$i]} FAILED:"
      cat "$WORK/systemd-${RUNS[$i]}.log" >&2
    fi
  done
fi
[ "$HOSTS_FAILED" -eq 0 ] || die "host scripts failed"

log "cleanup handled by trap."
printf '\n[integration] PASS on %s — person/group/membership/RBAC, service accounts, POSIX, SSH keys and domain shape verified; public + basic OAuth2 and SSO endpoints OK.\n' "$IMAGE"
