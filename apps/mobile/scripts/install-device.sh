#!/usr/bin/env bash
set -euo pipefail

# Build, re-sign (for 7-day Personal Team profiles), and install Vela onto a paired iPhone.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROJECT_PATH="${MOBILE_DIR}/Vela.xcodeproj"
SCHEME="Vela"
CONFIGURATION="Debug"
DEVICE_ID="${VELA_IOS_DEVICE:-}"
TEAM_ID="${DEVELOPMENT_TEAM:-}"
BUNDLE_ID="${PRODUCT_BUNDLE_IDENTIFIER:-si.velab.Vela}"
DERIVED_DATA="${MOBILE_DIR}/build/DeviceDerivedData"
SHOULD_LAUNCH="0"

usage() {
  cat <<'EOF'
Usage: ./scripts/install-device.sh [options]

Build, sign, and install Vela for iPhone (iOS 26.0+) onto a paired physical device.
Designed for 7-day free Apple Personal Team re-signing without opening Xcode.

Options:
  --device <udid|name>       Target device identifier or name (or set VELA_IOS_DEVICE).
                             Auto-selects when exactly one paired iPhone is available.
  --team <team-id>           Apple Development Team ID (or set DEVELOPMENT_TEAM).
  --bundle-id <bundle-id>    Override PRODUCT_BUNDLE_IDENTIFIER (default: si.velab.Vela).
  --configuration <cfg>      Xcode build configuration: Debug or Release (default: Debug).
  --launch                   Launch Vela on the device after installation.
  -h, --help                 Show this help message.

Examples:
  ./scripts/install-device.sh
  ./scripts/install-device.sh --team ABCDE12345 --launch
  VELA_IOS_DEVICE="My iPhone" ./scripts/install-device.sh --configuration Release
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --device)
      [[ $# -ge 2 ]] || { echo "Error: --device requires a value." >&2; exit 2; }
      DEVICE_ID="$2"
      shift 2
      ;;
    --team)
      [[ $# -ge 2 ]] || { echo "Error: --team requires a value." >&2; exit 2; }
      TEAM_ID="$2"
      shift 2
      ;;
    --bundle-id)
      [[ $# -ge 2 ]] || { echo "Error: --bundle-id requires a value." >&2; exit 2; }
      BUNDLE_ID="$2"
      shift 2
      ;;
    --configuration)
      [[ $# -ge 2 ]] || { echo "Error: --configuration requires a value." >&2; exit 2; }
      CONFIGURATION="$2"
      shift 2
      ;;
    --launch)
      SHOULD_LAUNCH="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'. Run with --help for usage." >&2
      exit 2
      ;;
  esac
done

for tool in xcodebuild xcrun python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Error: Required tool '$tool' was not found in PATH." >&2
    exit 1
  fi
done

if [[ ! -d "$PROJECT_PATH" ]]; then
  echo "Error: Xcode project not found at '$PROJECT_PATH'." >&2
  exit 1
fi

TMP_DEVICES_JSON="$(mktemp "${TMPDIR:-/tmp}/vela-devices.XXXXXX.json")"
trap 'rm -f "$TMP_DEVICES_JSON"' EXIT

if ! xcrun devicectl list devices --json-output "$TMP_DEVICES_JSON" >/dev/null 2>&1; then
  echo "Error: Failed to query connected iOS devices via 'xcrun devicectl list devices'." >&2
  echo "Make sure Xcode 26+ command-line tools are selected and your iPhone is unlocked and trusted." >&2
  exit 1
fi

RESOLVED_DEVICE="$(python3 - "$TMP_DEVICES_JSON" "$DEVICE_ID" <<'PY'
import json
import sys

json_path, requested = sys.argv[1], sys.argv[2].strip()
with open(json_path, "r", encoding="utf-8") as fh:
    payload = json.load(fh)

devices = payload.get("result", {}).get("devices", [])
iphones = []
for dev in devices:
    hw = dev.get("hardwareProperties", {})
    conn = dev.get("connectionProperties", {})
    props = dev.get("deviceProperties", {})
    platform = (hw.get("platform") or "").lower()
    if platform != "ios":
        continue
    udid = hw.get("udid") or dev.get("identifier") or ""
    identifier = dev.get("identifier") or udid
    name = props.get("name") or hw.get("marketingName") or "iPhone"
    pairing = (conn.get("pairingState") or "").lower()
    tunnel = (conn.get("tunnelState") or "").lower()
    if pairing and pairing != "paired":
        continue
    iphones.append({
        "udid": udid,
        "identifier": identifier,
        "name": name,
        "tunnel": tunnel,
    })

if not iphones:
    print("ERROR:No paired iPhone detected. Connect your iPhone via USB or Wi-Fi and trust this Mac.", file=sys.stderr)
    sys.exit(1)

if requested:
    matches = [
        d for d in iphones
        if requested.lower() in (d["udid"].lower(), d["identifier"].lower(), d["name"].lower())
    ]
    if not matches:
        available = ", ".join(f"{d['name']} ({d['udid']})" for d in iphones)
        print(f"ERROR:Device '{requested}' not found. Available paired iPhones: {available}", file=sys.stderr)
        sys.exit(1)
    chosen = matches[0]
else:
    if len(iphones) > 1:
        available = ", ".join(f"{d['name']} ({d['udid']})" for d in iphones)
        print(f"ERROR:Multiple paired iPhones detected ({available}). Pass --device <udid|name>.", file=sys.stderr)
        sys.exit(1)
    chosen = iphones[0]

print(f"{chosen['udid']}|{chosen['identifier']}|{chosen['name']}")
PY
)" || {
  echo "Device discovery failed. Re-run with --device <udid|name> after connecting your iPhone." >&2
  exit 1
}

IFS='|' read -r XCODE_UDID DEVICECTL_ID DEVICE_NAME <<< "$RESOLVED_DEVICE"
echo "Target device: ${DEVICE_NAME} (${XCODE_UDID})"

XCODE_ARGS=(
  -project "$PROJECT_PATH"
  -scheme "$SCHEME"
  -configuration "$CONFIGURATION"
  -destination "id=${XCODE_UDID}"
  -derivedDataPath "$DERIVED_DATA"
  -allowProvisioningUpdates
  "PRODUCT_BUNDLE_IDENTIFIER=${BUNDLE_ID}"
)

if [[ -n "$TEAM_ID" ]]; then
  XCODE_ARGS+=("DEVELOPMENT_TEAM=${TEAM_ID}")
fi

echo "Building and signing Vela (${CONFIGURATION})..."
if ! xcodebuild "${XCODE_ARGS[@]}" build; then
  echo "" >&2
  echo "Error: xcodebuild failed." >&2
  echo "If code signing failed, open apps/mobile/Vela.xcodeproj in Xcode once to select your Personal Team," >&2
  echo "or pass --team <YOUR_TEAM_ID> and a unique --bundle-id." >&2
  exit 1
fi

APP_PATH="${DERIVED_DATA}/Build/Products/${CONFIGURATION}-iphoneos/Vela.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "Error: Expected app bundle not found at '${APP_PATH}'." >&2
  exit 1
fi

echo "Installing ${APP_PATH} onto ${DEVICE_NAME}..."
xcrun devicectl device install app --device "$DEVICECTL_ID" "$APP_PATH"

if [[ "$SHOULD_LAUNCH" == "1" ]]; then
  echo "Launching ${BUNDLE_ID} on ${DEVICE_NAME}..."
  xcrun devicectl device process launch --device "$DEVICECTL_ID" "$BUNDLE_ID"
fi

echo "Done. Vela has been re-signed and installed on ${DEVICE_NAME}."
