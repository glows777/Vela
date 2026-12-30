#!/bin/bash
# Build, verify, and upload the personal Apple Silicon macOS Desktop artifacts
# from a clean tagged checkout to the GitHub Draft Release.
set -euo pipefail
export LC_ALL=C

if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'release-macos-local.sh must run on Apple Silicon macOS (darwin/arm64).' >&2
  exit 1
fi

cd "$(git rev-parse --show-toplevel)"

: "${TAG:?Set TAG=desktop-vX.Y.Z before running release-macos-local.sh}"
if [[ ! "$TAG" =~ ^desktop-v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]]; then
  echo "Invalid Desktop release tag: $TAG" >&2
  exit 1
fi

GH_REPO="${GH_REPO:-glows777/Vela}"
VELA_DESKTOP_INCLUDE_DMG="${VELA_DESKTOP_INCLUDE_DMG:-1}"
case "$VELA_DESKTOP_INCLUDE_DMG" in
  0|1) ;;
  *) echo 'Set VELA_DESKTOP_INCLUDE_DMG to 0 or 1.' >&2; exit 1 ;;
esac
export VELA_DESKTOP_INCLUDE_DMG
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

gh auth status >/dev/null

if [[ -z "${VELA_DESKTOP_UPDATE_PUBLIC_KEY:-}" ]]; then
  VELA_DESKTOP_UPDATE_PUBLIC_KEY=$(gh variable get VELA_DESKTOP_UPDATE_PUBLIC_KEY --repo "$GH_REPO")
fi
: "${VELA_DESKTOP_UPDATE_PUBLIC_KEY:?Missing VELA_DESKTOP_UPDATE_PUBLIC_KEY}"
export VELA_DESKTOP_UPDATE_PUBLIC_KEY

version=${TAG#desktop-v}
prerelease=false
if [[ "$version" == *-rc.* ]]; then prerelease=true; fi

tmp_base="${TMPDIR:-/tmp}"

# Prints: "published", "draft", or "missing"; fails loudly on API/auth errors or channel mismatch.
inspect_release_state() {
  local err_file out status err
  err_file=$(mktemp "${tmp_base%/}/vela-gh-err.XXXXXXXX")
  set +e
  out=$(gh release view "$TAG" --repo "$GH_REPO" --json isDraft,isPrerelease --jq '"\(.isDraft):\(.isPrerelease)"' 2>"$err_file")
  status=$?
  set -e
  err=$(cat "$err_file")
  rm -f "$err_file"
  if [[ "$status" -ne 0 ]]; then
    if [[ "$err" == *"release not found"* ]]; then
      echo missing
      return 0
    fi
    echo "Failed to inspect GitHub release $TAG on $GH_REPO: $err" >&2
    return 1
  fi
  if [[ "$out" == "false:$prerelease" ]]; then
    echo published
    return 0
  fi
  if [[ "$out" == "true:$prerelease" ]]; then
    echo draft
    return 0
  fi
  echo "Unexpected existing release state ($out) for $TAG." >&2
  return 1
}

initial_state=$(inspect_release_state)
if [[ "$initial_state" == published ]]; then
  echo "Release $TAG is already published; skipping local macOS upload."
  exit 0
fi

if [[ -e assets || -L assets ]]; then
  echo 'Refusing to overwrite existing assets/ entry in checkout root.' >&2
  exit 1
fi

work=$(mktemp -d "${tmp_base%/}/vela-macos-release.XXXXXXXX")
cleanup() {
  rm -rf assets "$work"
}
trap cleanup EXIT

mkdir assets
bun scripts/release.ts --notes desktop > "$work/desktop-notes.md"
test -s "$work/desktop-notes.md"

VELA_DESKTOP_RELEASE=1 \
VELA_DESKTOP_MAC_SIGNING=personal \
VELA_DESKTOP_INCLUDE_DMG="$VELA_DESKTOP_INCLUDE_DMG" \
TAG="$TAG" \
RUNNER_TEMP="$work" \
  bash apps/desktop/scripts/package-macos.sh

VELA_DESKTOP_MAC_SIGNING=personal \
VELA_DESKTOP_INCLUDE_DMG="$VELA_DESKTOP_INCLUDE_DMG" \
  bun apps/desktop/scripts/verify-macos-archive.ts assets

dmg="assets/Vela-$version-macos-arm64.dmg"
tarball="assets/Vela-$version-macos-arm64.tar.gz"

# Re-check immediately before creating a Draft Release to prevent duplicate drafts (TOCTOU).
state_now=$(inspect_release_state)
if [[ "$state_now" == published ]]; then
  echo "Release $TAG was published while building locally; skipping upload."
  exit 0
fi
if [[ "$state_now" == missing ]]; then
  flags=(--draft --verify-tag --latest=false --title "Vela Desktop $version" --notes-file "$work/desktop-notes.md")
  if [[ "$prerelease" == true ]]; then flags+=(--prerelease); fi
  gh release create "$TAG" --repo "$GH_REPO" "${flags[@]}"
fi

upload_assets=("$tarball")
if [[ "$VELA_DESKTOP_INCLUDE_DMG" == 1 ]]; then
  upload_assets=("$dmg" "$tarball")
fi
GH_REPO="$GH_REPO" bun apps/desktop/scripts/upload-release-asset.ts "$TAG" "${upload_assets[@]}"
echo "Uploaded verified macOS release assets for $TAG to draft release on $GH_REPO."
