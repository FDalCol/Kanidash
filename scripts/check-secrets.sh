#!/usr/bin/env bash
#
# check-secrets.sh — no secret in the public browser config, and nothing in
# deploy/ that turns off TLS verification.
#
#   bash scripts/check-secrets.sh          # this repository
#   bash scripts/check-secrets.sh DIR      # another tree (used by its CI test)
#
set -uo pipefail

ROOT=${1:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
cd "$ROOT" || exit 1
FAILED=0

# A bare "! grep" does not stop a CI step, so the exit code is read here:
# 0 = found, 1 = clean, anything else = grep could not do its job.
forbid() { # message pattern path
  grep -rniE -e "$2" -- "$3"
  case $? in
    0) printf '[secrets] FAIL: %s in %s\n' "$1" "$3" >&2; FAILED=1 ;;
    1) printf '[secrets] ok: no %s in %s\n' "$1" "$3" ;;
    *) printf '[secrets] FAIL: could not check %s\n' "$3" >&2; FAILED=1 ;;
  esac
}

forbid 'secret' 'client[ _-]?secret|private[ _-]?key|api[ _-]?key' js/config.js
# Caddy writes the directive without a value; a comment may name it.
forbid 'disabled TLS verification' '^[^#]*tls_insecure_skip_verify' deploy

exit "$FAILED"
