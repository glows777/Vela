#!/usr/bin/env bash
# Run against an ephemeral iOS device. Only the test target gets a custom Bridge reply.
set -euo pipefail
cd "$(dirname "$0")/.."
evidence=${VELA_MOBILE_EVIDENCE:-/tmp/vela-mobile-sim-$(date +%s)-$$}
mkdir -p "$evidence"
evidence=$(cd "$evidence" && pwd -P)
echo "Mobile evidence: $evidence"
scratch=$(mktemp -d /tmp/vela-ios.XXXXXX)
device=
runtime=
phase=prerequisites
status=FAIL
swift=NOT_RUN
build=NOT_RUN
bridge=NOT_RUN
cleanup() {
  local code=$? leaks=0
  set +e
  if [[ -n "$device" ]]; then
    xcrun simctl delete "$device" || leaks=$((leaks+1))
  fi
  cd / || exit 1
  find "$scratch" -depth -delete || leaks=$((leaks+1))
  if (( leaks )); then status=FAIL; code=1; fi
  printf '{"status":"%s","phase":"%s","swiftTest":"%s","build":"%s","bridgeUI":"%s","transport":"loopback fixture","runtime":"%s","leaks":%d}\n' \
    "$status" "$phase" "$swift" "$build" "$bridge" "$runtime" "$leaks" > "$evidence/summary.json" || exit 1
  cat "$evidence/summary.json"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
blocked() {
  status=BLOCKED
  phase=$1
  echo "BLOCKED: $phase" >&2
  if [[ ${VELA_VERIFY_ALLOW_BLOCKED:-0} == 1 ]]; then exit 0; fi
  exit 2
}
swift --version || blocked 'Swift toolchain unavailable'
phase='swift test'
swift=FAIL
(cd Packages/VelaMobile && swift test --scratch-path "$scratch/spm" --disable-automatic-resolution) > "$evidence/swift.log" 2>&1 || {
  tail -50 "$evidence/swift.log" >&2
  exit 1
}
swift=PASS
xcodebuild -version && xcrun --find simctl || blocked 'Xcode or simctl unavailable'
runtime=$(xcrun simctl list runtimes available | awk '/^iOS 26[. ]/ && !/unavailable/ {id=$NF} END {print id}') || blocked 'Cannot list simulator runtimes'
[[ -n "$runtime" ]] || blocked 'iOS 26 runtime unavailable'
phase='create simulator'
device=$(xcrun simctl create "Vela-verify-$$" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro "$runtime")

# Reuse the app's existing pairing and WebSocket test server in a private project copy.
# The synchronized test group picks up the added case without changing the checkout.
cp -R Vela.xcodeproj Vela VelaTests VelaUITests Info.plist "$scratch/"
ln -s "$PWD/Packages" "$scratch/Packages"
testFile="$scratch/VelaUITests/ChatStageUITests.swift"
# Use the real Bridge compiler and runtime. Only the transport and transcript are fixtures.
bun --no-env-file -e '
  import { createBridgeUiCompiler } from "../desktop/src/bridge/intelligent-ui.ts"
  const compiled = createBridgeUiCompiler().dispatch({
    method: "compile", source: "return <Text>Widget source</Text>", includeRuntime: true
  })
  const data = Buffer.from(JSON.stringify(compiled))
  if (compiled.status !== "ok" || data.length > 64000) throw Error("Invalid UI fixture or oversized WS frame")
  const fixture = await Bun.file("VelaUITests/ChatStageUITests.swift").text()
  const source = fixture.replaceAll("Self.transcriptPayload(for: terminal)", "Self.smokeTranscript(terminal)")
    .replace(`case "getTranscript":`, `case "compile":
            let json = Data(base64Encoded: "${data.toString("base64")}")!
            let result = try! JSONSerialization.jsonObject(with: json)
            sendJSON(["type": "res", "id": id, "ok": true, "data": result], on: conn)
        case "getTranscript":`)
  console.log(source)
' > "$testFile"
cat >> "$testFile" <<'SWIFT'

extension Slice5BridgeStubServer {
    private static func smokeTranscript(_ terminal: String) -> [String: Any] {
        let body = """
        **Bridge heading**

        ```vela-ui
        return <Text>Widget source</Text>
        ```

        ```html
        <!doctype html><h1>Artifact card</h1>
        ```
        """
        let message = ["id": "reply", "role": "assistant", "sessionId": terminal,
                       "text": body, "createdAt": "2026-12-20T06:10:00.000Z"]
        let segment = ["kind": "markdown", "id": "md", "text": body]
        let turn: [String: Any] = ["id": "turn", "message": message,
            "mergedMessageIds": ["reply"], "segments": [segment]]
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
xcodebuild "${args[@]}" build > "$evidence/build.log" 2>&1 || {
  tail -40 "$evidence/build.log" >&2
  exit 1
}
build=PASS
phase='Bridge transcript UI'
bridge=FAIL
result=$scratch/bridge.xcresult
code=0
xcodebuild "${args[@]}" -parallel-testing-enabled NO -collect-test-diagnostics never -resultBundlePath "$result" \
  -only-testing:VelaUITests/ChatStageUITests/testBridgeTranscriptSmoke test > "$evidence/test.log" 2>&1 || code=$?
if [[ -d "$result" ]]; then
  xcrun xcresulttool export attachments --path "$result" --output-path "$evidence/screenshots"
fi
if (( code )) || ! grep -q 'testBridgeTranscriptSmoke.*passed' "$evidence/test.log"; then
  tail -45 "$evidence/test.log" >&2
  exit 1
fi
bridge=PASS
phase=complete
status=PASS
