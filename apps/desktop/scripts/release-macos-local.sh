#!/bin/bash
# Build, verify, and upload the personal Apple Silicon macOS Desktop artifacts
# from a clean tagged checkout to the GitHub Draft Release.
set -euo pipefail

if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'release-macos-local.sh must run on Apple Silicon macOS (darwin/arm64).' >&2
  exit 1
fi

: "${TAG:?Set TAG=desktop-vX.Y.Z before running release-macos-local.sh}"
if [[ ! "$TAG" =~ ^desktop-v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]]; then
  echo "Invalid Desktop release tag: $TAG" >&2
  exit 1
fi

GH_REPO="${GH_REPO:-glows777/Vela}"
if [[ -n "$(git status --porcelain)" ]]; then
  echo 'Working tree has uncommitted changes; commit or clean before packaging a release.' >&2
  exit 1
fi

head_sha=$(git rev-parse HEAD)
tag_sha=$(git rev-parse "refs/tags/$TAG^{commit}")
if [[ "$head_sha" != "$tag_sha" ]]; then
  echo "HEAD ($head_sha) does not match tag $TAG ($tag_sha)." >&2
  exit 1
fi

if [[ -z "${VELA_DESKTOP_UPDATE_PUBLIC_KEY:-}" ]]; then
  VELA_DESKTOP_UPDATE_PUBLIC_KEY=$(gh variable get VELA_DESKTOP_UPDATE_PUBLIC_KEY --repo "$GH_REPO")
fi
: "${VELA_DESKTOP_UPDATE_PUBLIC_KEY:?Missing VELA_DESKTOP_UPDATE_PUBLIC_KEY}"
export VELA_DESKTOP_UPDATE_PUBLIC_KEY

version=${TAG#desktop-v}
prerelease=false
if [[ "$version" == *-rc.* ]]; then prerelease=true; fi

if state=$(gh release view "$TAG" --repo "$GH_REPO" --json isDraft,isPrerelease --jq '"\(.isDraft):\(.isPrerelease)"' 2>/dev/null); then
  if [[ "$state" == "false:$prerelease" ]]; then
    echo "Release $TAG is already published; skipping local macOS upload."
    exit 0
  fi
  if [[ "$state" != "true:$prerelease" ]]; then
    echo "Unexpected existing release state ($state) for $TAG." >&2
    exit 1
  fi
  draft_exists=1
else
  draft_exists=0
fi

if [[ -e assets ]]; then
  echo 'Refusing to overwrite existing assets/ directory in checkout root.' >&2
  exit 1
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/vela-macos-release.XXXXXXXX")
cleanup() {
  rm -rf assets "$work"
}
trap cleanup EXIT

mkdir assets
bun scripts/release.ts --notes desktop > "$work/desktop-notes.md"
test -s "$work/desktop-notes.md"

VELA_DESKTOP_RELEASE=1 \
VELA_DESKTOP_MAC_SIGNING=personal \
TAG="$TAG" \
RUNNER_TEMP="$work" \
  bash apps/desktop/scripts/package-macos.sh

bun apps/desktop/scripts/verify-macos-archive.ts assets

dmg="assets/Vela-$version-macos-arm64.dmg"
tarball="assets/Vela-$version-macos-arm64.tar.gz"

if [[ "$draft_exists" -eq 0 ]]; then
  flags=(--draft --verify-tag --latest=false --title "Vela Desktop $version" --notes-file "$work/desktop-notes.md")
  if [[ "$prerelease" == true ]]; then flags+=(--prerelease); fi
  gh release create "$TAG" --repo "$GH_REPO" "${flags[@]}"
fi

gh release upload "$TAG" "$dmg" "$tarball" --repo "$GH_REPO" --clobber
echo "Uploaded verified macOS release assets for $TAG to draft release on $GH_REPO."
