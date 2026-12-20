#!/usr/bin/env bash
# Regenerate the lifecycle-lease contract fixtures (spore-host/spawn-ts#143):
#
#   src/aws/testdata/lifecycle-markactive.libs-v<L>.json
#       every request github.com/spore-host/libs/lifecycle MarkActive sends at
#       libs v<L>, in order, with the answer lifecycletest.Fake (an in-memory
#       DynamoDB with DynamoDB's expression semantics) gave it, per scenario
#       (scripts/lifecycle-fixtures/libs/main.go). src/aws/lifecycle.contract.test.ts
#       replays them against src/aws/lifecycle.ts.
#   src/aws/testdata/lifecyclemark.spawn-v<S>.json
#       Go spawn's pkg/lifecyclemark at v<S>: RequiredActions, the control
#       region, the infra account, the call bound and unreachable window, and
#       its decisions as vectors (which scopes reach the global table, which
#       errors are refusals, which reject the credentials and how far, each
#       region's partition, which scopes a launch marks, and what each kind of
#       failed mark does: whether it refuses the create, how long its table,
#       another of its partition and one of another partition are skipped)
#       (scripts/lifecycle-fixtures/spawn/).
#       src/aws/lifecyclemark.test.ts holds src/aws/lifecyclemark.ts to them.
#
# Usage: scripts/gen-lifecycle-fixtures.sh <libs version> <spawn version>
#        scripts/gen-lifecycle-fixtures.sh 0.60.0 0.181.0
#
# Needs a Go toolchain and network access to the Go module proxy (no AWS). Both
# modules come from the module proxy, checked against the sum database, so the
# fixtures are what those tags say, not what a local checkout holds. Nothing is
# written outside a temp dir except the two fixtures.
#
# When moving a version: run this, rename the fixture paths in
# src/aws/lifecycle.contract.test.ts, src/aws/lifecyclemark.test.ts
# (LIBS_FIXTURE, SPAWN_FIXTURE) and src/aws/ec2.lease.test.ts, delete the old
# fixtures, and read the diff:
# a changed request is a change to the wire contract, which src/aws/lifecycle.ts
# must follow before the test passes again.
set -euo pipefail

L="${1:?usage: $0 <libs version, e.g. 0.60.0> <spawn version, e.g. 0.181.0>}"
S="${2:?usage: $0 <libs version, e.g. 0.60.0> <spawn version, e.g. 0.181.0>}"
L="${L#v}"
S="${S#v}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="${XTMP:-${HOME}/.xtmp}"
[ -d "$SCRATCH" ] || SCRATCH="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "$SCRATCH/spawn-ts-lifecycle.XXXXXX")"
trap 'chmod -R u+w "$WORK" 2>/dev/null; rm -rf "$WORK"' EXIT
export GOFLAGS=-mod=mod

LIBS_OUT="$ROOT/src/aws/testdata/lifecycle-markactive.libs-v${L}.json"
SPAWN_OUT="$ROOT/src/aws/testdata/lifecyclemark.spawn-v${S}.json"

# libs: a throwaway module that requires exactly libs v${L}.
mkdir -p "$WORK/libs"
cp "$ROOT/scripts/lifecycle-fixtures/libs/main.go" "$WORK/libs/"
cat > "$WORK/libs/go.mod" <<EOF
module spawntslifecyclefixtures

go 1.26

require github.com/spore-host/libs v${L}
EOF
(cd "$WORK/libs" && go mod tidy && go run . "$LIBS_OUT")
# The module tidy resolved must be the one asked for.
(cd "$WORK/libs" && go list -m github.com/spore-host/libs) | grep -qx "github.com/spore-host/libs v${L}" || {
  echo "libs did not resolve to v${L}" >&2
  exit 1
}

# spawn: the published module, with an in-package helper (the decisions are
# unexported).
SRC="$(cd "$WORK" && go mod download -json "github.com/spore-host/spawn@v${S}" | sed -n 's/.*"Dir": "\(.*\)".*/\1/p')"
[ -n "$SRC" ] || { echo "could not download spawn v${S}" >&2; exit 1; }
cp -R "$SRC" "$WORK/spawn"
chmod -R u+w "$WORK/spawn"
cp "$ROOT/scripts/lifecycle-fixtures/spawn/zz_spawnts_fixtures.go" "$WORK/spawn/pkg/lifecyclemark/"
mkdir -p "$WORK/spawn/internal/spawntsleasefixtures"
cp "$ROOT/scripts/lifecycle-fixtures/spawn/main.go" "$WORK/spawn/internal/spawntsleasefixtures/"
(cd "$WORK/spawn" && go run ./internal/spawntsleasefixtures "$SPAWN_OUT")

echo "wrote $LIBS_OUT"
echo "wrote $SPAWN_OUT"
