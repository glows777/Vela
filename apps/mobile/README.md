# Vela for iPhone

<img src="Preview/Welcome.jpg" width="232" align="right" alt="Vela at sunset on a strip of paper emerging from the red 3D printer">

Vela for iPhone is a native **iOS 26.0+** Swift 6 / SwiftUI client for your Vela Host Bridge over Tailscale. It combines the 3D Metal **Paper Press** onboarding with a **Mono + Liquid Glass** workspace, real 5-engine brand vector icons (`claude`, `codex`, `pi`, `agy`, `vela`), Keychain-backed QR/URL pairing, and a local SwiftPM package architecture (`Packages/VelaMobile`).

## Architecture

- **[Vela.xcodeproj](Vela.xcodeproj)**: Thin iOS 26+ app shell containing `VelaApp.swift`, `Welcome.swift`, the 3D Metal Paper Press (`Vela/Stage/*`), fonts, sounds, artwork, `Info.plist`, and Xcode unit/UI tests.
- **[Packages/VelaMobile](Packages/VelaMobile)**: Local SwiftPM package (`swift-tools-version: 6.2`, Swift 6 strict concurrency):
  - `VelaProtocol`: `Codable` + `Sendable` wire models aligned with `apps/desktop/src/shared/{herdr,herdr-machines,herdr-model,workspace-inspector,bridge}.ts`, binary PTY frame codec (`PTYFrameCodec`), `vela://pair` & `vela://terminal` deep-link parser (`VelaDeepLink`), WebSocket + `/v1/health` client (`BridgeClient`), `KeychainCredentialStore`, and `ProvisioningExpiryReader`.
  - `VelaUI`: Mono Light / OLED Dark theme & iOS 26 Liquid Glass helpers, 5-engine brand vector shapes (`EngineIcon`), camera QR scanner (`QRScannerView`), Tailscale Bridge pairing flow (`PairingView`), and the floating Liquid Glass root shell (`VelaRootView`).
  - `VelaMobileTests`: Fast macOS Swift Testing suite covering wire decoding, binary PTY framing, deep links, provisioning profile expiry parsing, and credential storage.

<br clear="right">

## Paper Press & Tailscale Bridge Pairing

- Pull the paper up or down, swipe horizontally, or drag the silver dial. Tap the green key, dial, or **Continue** to advance; tap the paper plane to fly it around the roll.
- On the last panel, tap **Get started** to tear off the postcard and reveal **Connect to Host Bridge**.
- Pair with your host running the Vela Host Bridge over Tailscale using any of three methods:
  1. **Scan QR**: Scans the `vela://pair?...` QR code printed by `bun run --cwd apps/desktop bridge:pair`.
  2. **Paste Link**: Parses a `vela://pair?...` URI from the clipboard (or tap a `vela://pair?...` link directly in iOS).
  3. **Manual Setup**: Enter your `https://` (recommended via `tailscale serve`) or `http://` Bridge URL and 256-bit Bearer token.
- Vela verifies `GET /v1/health` with `Authorization: Bearer <token>` before storing credentials in the iOS Keychain (`kSecAttrAccessibleAfterFirstUnlock`).
- Once paired, the app switches to the Mono Liquid Glass root shell (`Inbox`, `Agents`, `Settings`, and the detached iOS 26 search tab). You can replay the Paper Press intro or re-pair anytime from **Settings**.

## Verify

### 1. SwiftPM protocol tests (fast, macOS)

```sh
cd Packages/VelaMobile && swift test
```

### 2. Full iOS Simulator test suite (Metal, brand icons, Paper Press & Pairing UI)

Run from `apps/mobile/` with Xcode 26.6+ and an available iOS 26 simulator listed by `xcrun simctl list devices available`:

```sh
xcodebuild -project Vela.xcodeproj -scheme Vela \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -parallel-testing-enabled NO test
```

## Install on a physical iPhone (7-day Personal Team)

Vela supports free Apple Personal Team signing (7-day provisioning cycle). **Settings → Personal Signing** reads `embedded.mobileprovision` at launch to show the remaining countdown before expiry.

To build, re-sign, and install onto a paired iPhone in one command:

```sh
./scripts/install-device.sh
```

Pass `--team <TEAM_ID>`, `--bundle-id <BUNDLE_ID>`, `--device <UDID|NAME>`, or `--launch` as needed (run `./scripts/install-device.sh --help` for full options).

## Art and rendering

- [PressMesh.swift](Vela/Stage/PressMesh.swift) constructs the case, dial, mechanical key, cutter, folded plane, and joined paper roll. [PressPose.swift](Vela/Stage/PressPose.swift) shares camera projection between rendering and touch handling.
- [PressMotion.swift](Vela/Stage/PressMotion.swift) drives the timeline; [PressView.swift](Vela/Stage/PressView.swift) coordinates MetalKit, input, sound, and SwiftUI.
- [Press.metal](Vela/Stage/Press.metal) shades the paper roll and torn postcard over [dusk](Vela/Art/dusk.webp), [night](Vela/Art/night.webp), and [dawn](Vela/Art/dawn.webp).
- The Barlow Condensed ExtraBold wordmark is licensed under the [SIL Open Font License](Vela/Art/Barlow-LICENSE.txt). To regenerate the optional mechanical sound cues, run `python3 ArtTools/Sounds.py`.
