#!/usr/bin/env bash
#
# build-release.sh — build the release files in dist/ from the last commit.
#
#   bash scripts/build-release.sh           # kanidash-vX.Y.Z.zip, .sha256, notes
#   bash scripts/build-release.sh v1.4.0    # same, after checking the tag
#   bash scripts/build-release.sh v1.4.0-rc.1   # release candidate of 1.4.0
#
# The tag must be the version in package.json, or a release candidate of that
# same version. The files keep the final version number, so a candidate that
# passes its test can be tagged vX.Y.Z on the very same commit.
#
# The zip holds every tracked file at its root, with one difference:
# js/config.js is shipped as js/config.example.js. Extracting a new version
# over an installation therefore never replaces the site's own js/config.js.
#
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
die() { printf '[release] ERROR: %s\n' "$*" >&2; exit 1; }

VERSION=$(git show HEAD:package.json | tr -d '\r' | sed -n 's/^  "version": "\([^"]*\)".*/\1/p')
[ -n "$VERSION" ] || die "no version in package.json"

section() { # changelog heading — prints the text below it
  git show HEAD:CHANGELOG.md | tr -d '\r' | awk -v h="## [$1]" '
    index($0, h) == 1 { on = 1; next }
    /^## \[/ || /^\[[^]]*\]: / { on = 0 }
    on { print }'
}

TAG="v$VERSION"
RC_NOTE=
if [ $# -gt 0 ]; then
  if [ "$1" != "$TAG" ]; then
    RC=${1#"$TAG-rc."}
    [ "$1" = "$TAG-rc.$RC" ] && [[ $RC =~ ^[1-9][0-9]*$ ]] \
      || die "tag $1 does not match package.json version $VERSION (expected $TAG or $TAG-rc.N)"
    RC_NOTE="⚠️ **Release candidate $RC of $VERSION, for testing only.**

"
  fi
  TAG=$1
  [ -z "$(section Unreleased | tr -d '[:space:]')" ] \
    || die "CHANGELOG [Unreleased] is not empty: move its entries under [$VERSION]"
fi
CHANGES=$(section "$VERSION")
[ -n "$CHANGES" ] || die "CHANGELOG has no [$VERSION] section"

NAME="kanidash-$TAG"
mkdir -p dist

# Rename the file in a separate index: the working tree and the real index
# are not touched.
export GIT_INDEX_FILE="$ROOT/dist/.release-index"
git read-tree HEAD
CONFIG=$(git rev-parse HEAD:js/config.js)
git update-index --force-remove js/config.js
git update-index --add --cacheinfo "100644,$CONFIG,js/config.example.js"
git -c core.autocrlf=false archive --format=zip -o "dist/$NAME.zip" "$(git write-tree)"
unset GIT_INDEX_FILE

(cd dist && sha256sum "$NAME.zip" > "$NAME.zip.sha256")

cat > "dist/$NAME.notes.md" <<NOTES
${RC_NOTE}**Installing from the zip**: copy \`js/config.example.js\` to \`js/config.js\`
and set your URLs (\`deploy/setup.sh\` does it for you).

**Upgrading**: extract the zip over the installation. It contains no
\`js/config.js\`, so yours is kept. Then hard-refresh the browser.

**Before upgrading Kanidm itself, back up its database**: Kanidm cannot go
back to an earlier version. See \`deploy/README.md\`.

$CHANGES
NOTES
printf '[release] dist/%s.zip\n' "$NAME"
