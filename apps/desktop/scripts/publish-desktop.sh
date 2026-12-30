#!/bin/bash
set -euo pipefail
version=${TAG#desktop-v}
notes="$RUNNER_TEMP/desktop-notes.md"
test -s "$notes"
prerelease=false
if [[ "$version" == *-rc.* ]]; then prerelease=true; fi

manifest_asset_names() {
  bun -e '
    import { readDesktopRelease } from "./apps/desktop/src/main/updates/feed.ts";
    const envelope = JSON.parse(await Bun.file(process.argv[1]).text());
    const release = readDesktopRelease(
      envelope,
      process.env.VELA_DESKTOP_UPDATE_PUBLIC_KEY ?? "",
    );
    for (const asset of release.assets) {
      const name = asset.url.split("/").pop();
      if (!name) process.exit(1);
      console.log(name);
    }
  ' "$1"
}

files=()
if [[ -f assets/desktop-update.json ]]; then
  manifest_names=$(manifest_asset_names assets/desktop-update.json)
  while IFS= read -r name; do
    [[ -n "$name" ]] && files+=("$name")
  done <<< "$manifest_names"
  files+=(desktop-update.json)
else
  files=("Vela-$version-macos-arm64.tar.gz" "Vela-$version-linux-x64.tar.gz" desktop-update.json)
  if [[ "${VELA_DESKTOP_INCLUDE_DMG:-1}" != 0 ]]; then
    files=("Vela-$version-macos-arm64.dmg" "${files[@]}")
  fi
fi

upload_files=("${files[@]}")
if [[ "${VELA_DESKTOP_MACOS_IN_DRAFT:-}" == 1 ]]; then
  upload_files=("Vela-$version-linux-x64.tar.gz" desktop-update.json)
fi

verify_exact_remote_assets() {
  local remote_names remote_name expected found
  remote_names=$(gh release view "$TAG" --json assets --jq '.assets[].name')
  while IFS= read -r remote_name; do
    [[ -n "$remote_name" ]] || continue
    found=0
    for expected in "${files[@]}"; do
      if [[ "$remote_name" == "$expected" ]]; then
        found=1
        break
      fi
    done
    if [[ "$found" -ne 1 ]]; then
      echo "Refusing to publish $TAG: unexpected or unsigned asset '$remote_name' found on Draft Release." >&2
      exit 1
    fi
  done <<< "$remote_names"
}

verify_uploaded() {
  local directory
  directory=$(mktemp -d "$RUNNER_TEMP/download.XXXXXXXX")
  if [[ ! -f assets/desktop-update.json ]]; then
    gh release download "$TAG" --dir "$directory" --pattern desktop-update.json --clobber
    local remote_manifest_names
    remote_manifest_names=$(manifest_asset_names "$directory/desktop-update.json")
    local manifest_files=()
    while IFS= read -r name; do
      [[ -n "$name" ]] && manifest_files+=("$name")
    done <<< "$remote_manifest_names"
    local patterns=()
    for file in "${manifest_files[@]}"; do patterns+=(--pattern "$file"); done
    gh release download "$TAG" --dir "$directory" "${patterns[@]}" --clobber
  else
    local patterns=()
    for file in "${files[@]}"; do patterns+=(--pattern "$file"); done
    gh release download "$TAG" --dir "$directory" "${patterns[@]}"
  fi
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
  # If a fresh draft must be created, upload all local assets rather than assuming macOS exists remotely.
  upload_files=("${files[@]}")
  gh release create "$TAG" --draft --verify-tag --latest=false --prerelease="$prerelease" \
    --title "Vela Desktop $version" --notes-file "$notes"
fi
gh release upload "$TAG" "${upload_files[@]/#/assets/}" --clobber
verify_uploaded
verify_exact_remote_assets
gh release edit "$TAG" --draft=false --latest=false --notes-file "$notes"
