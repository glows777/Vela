#!/bin/bash
# Run only on an ephemeral macOS release runner, from the repository root.
set -euo pipefail
signing=${VELA_DESKTOP_MAC_SIGNING-developer-id}
case "$signing" in
  personal)
    if [[ -n "${VELA_DESKTOP_SIGNING_KEYCHAIN:-}" ]]; then
      echo 'Unset VELA_DESKTOP_SIGNING_KEYCHAIN for personal releases.' >&2
      exit 1
    fi
    ;;
  developer-id)
    : "${VELA_MAC_CERTIFICATE:?Missing Developer ID Application PKCS#12}"
    : "${VELA_MAC_CERTIFICATE_PASSWORD:?Missing PKCS#12 password}"
    : "${VELA_APPLE_TEAM_ID:?Missing Developer ID team}"
    : "${VELA_APPLE_API_KEY:?Missing App Store Connect private key}"
    : "${VELA_APPLE_API_KEY_ID:?Missing key ID}"
    : "${VELA_APPLE_API_ISSUER:?Missing issuer}"
    ;;
  *) echo 'Set VELA_DESKTOP_MAC_SIGNING to personal or developer-id.' >&2; exit 1 ;;
esac
: "${VELA_DESKTOP_UPDATE_PUBLIC_KEY:?Missing Desktop update key}"
: "${TAG:?}" "${RUNNER_TEMP:?}"
if [[ "${VELA_DESKTOP_RELEASE:-}" != 1 ]]; then
  echo 'Set VELA_DESKTOP_RELEASE=1 to package a release.' >&2
  exit 1
fi
include_dmg="${VELA_DESKTOP_INCLUDE_DMG:-1}"
case "$include_dmg" in
  0|1) ;;
  *) echo 'Set VELA_DESKTOP_INCLUDE_DMG to 0 or 1.' >&2; exit 1 ;;
esac

work=$(mktemp -d "$RUNNER_TEMP/desktop.XXXXXXXX")
keychain=''
cleanup() {
  if [[ -f "$keychain" ]]; then security delete-keychain "$keychain"; fi
  rm -rf "$work"
}
trap cleanup EXIT

notarize() {
  xcrun notarytool submit "$1" --key "$work/key.p8" --key-id "$VELA_APPLE_API_KEY_ID" \
    --issuer "$VELA_APPLE_API_ISSUER" --wait --output-format json > "$work/result.json"
  jq -e '.status == "Accepted"' "$work/result.json" || { cat "$work/result.json"; exit 1; }
  xcrun stapler staple "$2"
  xcrun stapler validate "$2"
}

bundle=apps/desktop/out/Vela-darwin-arm64
app="$bundle/Vela.app"
if [[ "$signing" == developer-id ]]; then
  keychain="$work/release.keychain-db"
  password=$(openssl rand -hex 32)
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings -lut 3600 "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  printf %s "$VELA_MAC_CERTIFICATE" | base64 -D > "$work/cert.p12"
  security import "$work/cert.p12" -k "$keychain" -P "$VELA_MAC_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain"
  rm "$work/cert.p12"
  api_key=$VELA_APPLE_API_KEY
  unset VELA_MAC_CERTIFICATE VELA_MAC_CERTIFICATE_PASSWORD VELA_APPLE_API_KEY
  VELA_DESKTOP_SIGNING_KEYCHAIN="$keychain" bun run desktop:package
  codesign --verify --deep --strict "$app"
  codesign -dv --verbose=4 "$app" 2> "$work/signature"
  grep -q '^Authority=Developer ID Application:' "$work/signature"
  grep -Fxq "TeamIdentifier=$VELA_APPLE_TEAM_ID" "$work/signature"
  grep -q 'flags=.*runtime' "$work/signature"
  grep -q '^Timestamp=' "$work/signature"
  printf %s "$api_key" | base64 -D > "$work/key.p8"
  ditto -c -k --keepParent "$app" "$work/app.zip"
  notarize "$work/app.zip" "$app"
else
  bun run desktop:package
fi
grep -aFq "$VELA_DESKTOP_UPDATE_PUBLIC_KEY" "$app/Contents/Resources/app.asar"
bun apps/desktop/scripts/verify-macos.ts "$app"
bun run desktop:verify --packaged "$app"
if [[ "$signing" == developer-id ]]; then
  xcrun stapler validate "$app"
fi

base="assets/Vela-${TAG#desktop-v}-macos-arm64"
build_tarball() {
  if command -v pigz >/dev/null 2>&1; then
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$bundle" Vela.app | pigz -1 > "$base.tar.gz"
  else
    COPYFILE_DISABLE=1 tar --no-xattrs --options gzip:compression-level=1 -czf "$base.tar.gz" -C "$bundle" Vela.app
  fi
}

if [[ "$include_dmg" == 1 ]]; then
  build_tarball &
  tar_pid=$!
  (
    image="$work/image"
    mkdir "$image"
    cp -a "$app" "$image/"
    cp "$bundle/LICENSE" "$bundle/LICENSES.chromium.html" "$bundle/version" "$image/"
    ln -s /Applications "$image/Applications"
    hdiutil create -volname Vela -srcfolder "$image" -format UDZO -imagekey zlib-level=1 "$base.dmg"
  ) &
  dmg_pid=$!
  tar_rc=0
  dmg_rc=0
  wait "$tar_pid" || tar_rc=$?
  wait "$dmg_pid" || dmg_rc=$?
  if [[ "$tar_rc" -ne 0 || "$dmg_rc" -ne 0 ]]; then
    echo "Parallel macOS packaging failed (tar_rc=$tar_rc, dmg_rc=$dmg_rc)." >&2
    exit 1
  fi
  if [[ "$signing" == developer-id ]]; then
    codesign --keychain "$keychain" --timestamp --sign 'Developer ID Application:' "$base.dmg"
    notarize "$base.dmg" "$base.dmg"
  else
    codesign --sign - "$base.dmg"
  fi
  codesign --verify --strict "$base.dmg"
  hdiutil verify "$base.dmg"
else
  build_tarball
fi
