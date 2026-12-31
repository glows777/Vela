#!/usr/bin/env bash
# Run against an ephemeral iOS device. Only the test target gets a custom Bridge reply.
set -euo pipefail
cd "$(dirname "$0")/.."
evidence=${VELA_MOBILE_EVIDENCE:-/tmp/vela-mobile-sim-$(date +%s)-$$}
mkdir -p "$evidence"
evidence=$(cd "$evidence" && pwd -P)
echo "Mobile evidence: $evidence"
scratch=$(mktemp -d /tmp/vela-ios.XXXXXX)
scratch=$(cd "$scratch" && pwd -P)
child=
# Waiting for a background child lets Bash dispatch TERM immediately.
run_child() {
  local rc=0
  "$@" &
  child=$!
  wait "$child" || rc=$?
  child=
  return "$rc"
}
interrupt() {
  trap '' INT TERM
  if [[ -n "$child" ]]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" || true
  fi
  status=FAIL
  exit "$1"
}
runtime=
phase=prerequisites
status=FAIL
swift=NOT_RUN
build=NOT_RUN
bridge=NOT_RUN
host=NOT_RUN
cleanup() {
  local code=$? leaks=0
  trap '' INT TERM
  set +e
  if [[ -s "$scratch/device" ]]; then
    run_child xcrun simctl delete "$(<"$scratch/device")" || leaks=$((leaks+1))
  fi
  cd / || exit 1
  if [[ -e "$scratch/cleanup-failed" || -S "$scratch/hc.sock" ]]; then
    echo "Unresolved host resources preserved in $scratch" >&2
    leaks=$((leaks+1))
  elif (( ! leaks )); then
    find "$scratch" -depth -delete || leaks=$((leaks+1))
  fi
  if (( leaks )); then status=FAIL; code=1; fi
  printf '{"status":"%s","phase":"%s","swiftTest":"%s","build":"%s","hostBridgeRpc":"%s","simulatorUi":"%s","transport":"live host WS, simulator replay","runtime":"%s","leaks":%d}\n' \
    "$status" "$phase" "$swift" "$build" "$host" "$bridge" "$runtime" "$leaks" > "$evidence/summary.json" || exit 1
  cat "$evidence/summary.json"
  exit "$code"
}
trap cleanup EXIT
trap 'interrupt 130' INT
trap 'interrupt 143' TERM
blocked() {
  status=BLOCKED
  phase=$1
  echo "BLOCKED: $phase" >&2
  if [[ ${VELA_VERIFY_ALLOW_BLOCKED:-0} == 1 ]]; then exit 0; fi
  exit 2
}
command -v swift >/dev/null || blocked 'Swift toolchain unavailable'
run_child swift --version || blocked 'Swift toolchain unavailable'
phase='swift test'
swift=FAIL
run_child swift test --package-path Packages/VelaMobile --scratch-path "$scratch/spm" --disable-automatic-resolution > "$evidence/swift.log" 2>&1 || {
  tail -50 "$evidence/swift.log" >&2
  exit 1
}
swift=PASS
phase='host Bridge RPC'
command -v hc >/dev/null && command -v codex >/dev/null || blocked 'hc or Codex unavailable'
host=FAIL
mkdir "$scratch/home"
run_child env -i "PATH=$PATH" "HOME=$scratch/home" "TMPDIR=$scratch" bun --cwd ../desktop --no-env-file scripts/verify-mobile-bridge.ts "$scratch" > "$evidence/host.log" 2>&1 || {
  cat "$evidence/host.log" >&2
  exit 1
}
host=PASS
command -v xcodebuild >/dev/null && command -v xcrun >/dev/null || blocked 'Xcode or xcrun unavailable'
run_child xcrun --find simctl || blocked 'simctl unavailable'
phase='Xcode version'
run_child xcodebuild -version
phase='list simulator runtimes'
run_child xcrun simctl list runtimes available > "$scratch/runtimes"
runtime=$(awk '/^iOS 26[. ]/ && !/unavailable/ {id=$NF} END {print id}' "$scratch/runtimes")
[[ -n "$runtime" ]] || blocked 'iOS 26 runtime unavailable'
phase='create simulator'
run_child xcrun simctl create "Vela-verify-$$" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro "$runtime" > "$scratch/device"
device=$(<"$scratch/device")

# Replay the live transcript and ui.compile output through the existing pairing fixture.
cp -R Vela.xcodeproj Vela VelaTests VelaUITests Info.plist "$scratch/"
ln -s "$PWD/Packages" "$scratch/Packages"
testFile="$scratch/VelaUITests/ChatStageUITests.swift"
run_child bun --no-env-file -e '
  const {compiled,text,displaySegments} = await Bun.file(process.argv[1]).json()
  const data = Buffer.from(JSON.stringify(compiled))
  const segData = Buffer.from(JSON.stringify(displaySegments))
  if (data.length > 64000 || segData.length > 64000) throw Error("Oversized WS frame")
  const fixture = await Bun.file("VelaUITests/ChatStageUITests.swift").text()
  const source = fixture.replaceAll("Self.transcriptPayload(for: terminal)", "Self.smokeTranscript(terminal)")
    .replace(`case "getTranscript":`, `case "compile":
            let json = Data(base64Encoded: "${data.toString("base64")}")!
            let result = try! JSONSerialization.jsonObject(with: json)
            sendJSON(["type": "res", "id": id, "ok": true, "data": result], on: conn)
        case "getTranscript":`)
  console.log(source)
  console.log(`private let smokeBody = ${JSON.stringify(text)}`)
  console.log(`private let smokeDisplaySegmentsBase64 = ${JSON.stringify(segData.toString("base64"))}`)
' "$scratch/reply.json" > "$testFile"
cat >> "$testFile" <<'SWIFT'

extension Slice5BridgeStubServer {
    private static func smokeTranscript(_ terminal: String) -> [String: Any] {
        let body = smokeBody
        let message = ["id": "reply", "role": "assistant", "sessionId": terminal,
                       "text": body, "createdAt": "2026-12-20T06:10:00.000Z"]
        let segment = ["kind": "markdown", "id": "md", "text": body]
        let displaySegmentsData = Data(base64Encoded: smokeDisplaySegmentsBase64)!
        let displaySegments = try! JSONSerialization.jsonObject(with: displaySegmentsData)
        let turn: [String: Any] = ["id": "turn", "message": message,
            "mergedMessageIds": ["reply"], "segments": [segment], "displaySegments": displaySegments]
        var state = transcriptPayload(for: terminal)
        state["messages"] = [message]
        state["canonicalTurns"] = [turn]
        state["hasEarlier"] = false
        state["totalLines"] = 1
        return state
    }
}

extension ChatStageUITests {
    func testBridgeTranscriptSmoke() throws {
        let token = UUID().uuidString
        let server = try Slice5BridgeStubServer(expectedToken: token)
        defer { server.stop() }
        let app = launchCleanApp()
        pair(app: app, port: server.port, token: token)
        let row = app.staticTexts["Bridge Server"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        func text(_ marker: String) -> XCUIElement {
            app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", marker)).firstMatch
        }
        let heading = text("Bridge heading")
        let artifact = text("Artifact card")
        let widget = app.staticTexts.matching(NSPredicate(format: "label == %@", "Widget source")).firstMatch
        for element in [heading, widget, artifact] {
            XCTAssertTrue(element.waitForExistence(timeout: 12), element.description)
        }
        attachScreenshot("BridgeTranscript")
        // The fenced source is read-only. Verify its visible frame and the card's action.
        for element in [heading, widget, artifact] {
            XCTAssertFalse(element.frame.isEmpty, element.description)
            XCTAssertTrue(app.frame.contains(element.frame), element.description)
        }
        XCTAssertTrue(app.buttons["Copy code block"].firstMatch.isHittable)
        XCTAssertLessThanOrEqual(heading.frame.maxY, widget.frame.minY)
        XCTAssertLessThanOrEqual(widget.frame.maxY, artifact.frame.minY)
        XCTAssertEqual(app.state, .runningForeground)
    }
}
SWIFT
cd "$scratch"
args=(-project Vela.xcodeproj -scheme Vela -destination "platform=iOS Simulator,id=$device"
      -derivedDataPath "$scratch/derived" -disableAutomaticPackageResolution)
phase='xcodebuild build'
build=FAIL
run_child xcodebuild "${args[@]}" build > "$evidence/build.log" 2>&1 || {
  tail -40 "$evidence/build.log" >&2
  exit 1
}
build=PASS
phase='Bridge transcript UI'
bridge=FAIL
result=$scratch/bridge.xcresult
code=0
run_child xcodebuild "${args[@]}" -parallel-testing-enabled NO -collect-test-diagnostics never -resultBundlePath "$result" \
  -only-testing:VelaUITests/ChatStageUITests/testBridgeTranscriptSmoke \
  -only-testing:VelaTests/ProjectDisplaySegmentsRenderTests test > "$evidence/test.log" 2>&1 || code=$?
if [[ -d "$result" ]]; then
  run_child xcrun xcresulttool export attachments --path "$result" --output-path "$evidence/screenshots"
fi
if (( code )) || ! grep -q 'testBridgeTranscriptSmoke.*passed' "$evidence/test.log" || ! grep -q 'ProjectDisplaySegmentsRenderTests.*passed' "$evidence/test.log"; then
  tail -45 "$evidence/test.log" >&2
  exit 1
fi
bridge=PASS
phase=complete
status=PASS
