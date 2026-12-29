#!/bin/bash
set -euo pipefail
version=${TAG#desktop-v}
notes="$RUNNER_TEMP/desktop-notes.md"
test -s "$notes"
prerelease=false
if [[ "$version" == *-rc.* ]]; then prerelease=true; fi
files=("Vela-$version-macos-arm64.dmg" "Vela-$version-macos-arm64.tar.gz" "Vela-$version-linux-x64.tar.gz" desktop-update.json)
upload_files=("${files[@]}")
if [[ "${VELA_DESKTOP_MACOS_IN_DRAFT:-}" == 1 ]]; then
  upload_files=("Vela-$version-linux-x64.tar.gz" desktop-update.json)
fi

verify_uploaded() {
  local directory
  directory=$(mktemp -d "$RUNNER_TEMP/download.XXXXXXXX")
  local patterns=()
  for file in "${files[@]}"; do patterns+=(--pattern "$file"); done
  gh release download "$TAG" --dir "$directory" "${patterns[@]}"
  bun apps/desktop/scripts/update-feed.ts verify "$directory"
}

if release=$(gh release view "$TAG" --json isDraft,isPrerelease --jq '"\(.isDraft):\(.isPrerelease)"'); then
  if [[ "$release" == "false:$prerelease" ]]; then
    # A completed retry must never replace public assets, even with a fresh signed build.
    verify_uploaded
    exit 0
  fi
  if [[ "$release" != "true:$prerelease" ]]; then
    echo "Unexpected Desktop release state or channel for $TAG" >&2
    exit 1
  fi
else
  # If a fresh draft must be created, upload all four local assets rather than assuming macOS exists remotely.
  upload_files=("${files[@]}")
  gh release create "$TAG" --draft --verify-tag --latest=false --prerelease="$prerelease" \
    --title "Vela Desktop $version" --notes-file "$notes"
fi
gh release upload "$TAG" "${upload_files[@]/#/assets/}" --clobber
verify_uploaded
gh release edit "$TAG" --draft=false --latest=false
