# Vela for iPhone

<img src="Preview/Welcome.jpg" width="232" align="right" alt="Vela at sunset on a strip of paper emerging from the red 3D printer">

**Paper Press** is a native SwiftUI and Metal introduction to Vela. A pocket printer feeds three illustrated panels through the same slot. The last panel tears off to become a postcard above an editable task draft.

Open [Vela.xcodeproj](Vela.xcodeproj), select **Vela**, choose an iPhone simulator and press Run. The project targets iOS 17 or later on iPhone in portrait orientation. Use Xcode with the iOS platform, a simulator runtime and the Metal toolchain installed. To run on a physical iPhone, choose a signing team and an available bundle ID in **Signing & Capabilities**.

## Try the press

- Pull the paper up or down, swipe horizontally or drag the silver dial. The paper, dial, page indicator and caption move together. Release to settle on a page.
- Tap the green key, the dial or **Continue** to feed the next print. Tap a page indicator to jump directly to it. Tap the paper plane to send it around the roll.
- The speaker enables mechanical sounds. They start muted and respect Silent Mode. The pause control stops motion and keeps page navigation available. Reduce Motion starts in the same stationary mode.
- On the last page, tap **Get started** to detach the postcard. The next launch goes straight to the draft. The circular arrow replays the introduction without clearing the draft.

<br clear="right">

## Task drafts

Write a message or choose **Catch me up** or **Find action items**. **Copy task** puts the text on the system clipboard. **Share task** opens the iOS share sheet. For a [Lark group with Vela](../../docs/channels.md), mention Vela in the group to start work.

This build works offline. It has no daemon connection or account sign-in. The app stores the welcome and sound preferences locally. Draft text stays in memory until you clear it or the process exits. Only the copy and share actions pass it outside the app.

## Verify

Run the following from this directory with an installed simulator listed by `xcrun simctl list devices available`. The UI tests use standard text size and motion enabled. The example uses Xcode 26.6 and the iOS 26.5 runtime.

```sh
xcodebuild -project Vela.xcodeproj -scheme Vela \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -parallel-testing-enabled NO test
```

The test targets exercise feed timing, interrupted and reversed drags, pause and motion reduction, the paper seam, control projection, actual Metal frames, bundled sound files, the physical controls, backgrounding, relaunch and draft retention. Check haptic feedback, Silent Mode and sustained frame rate on a signed device.

## Art and rendering

- [PressMesh.swift](Vela/Stage/PressMesh.swift) constructs the case, dial, mechanical key, cutter, folded plane and two joined sections of the paper. [PressPose.swift](Vela/Stage/PressPose.swift) shares camera projection between rendering and touch handling.
- [PressMotion.swift](Vela/Stage/PressMotion.swift) runs the timeline. [PressView.swift](Vela/Stage/PressView.swift) coordinates MetalKit, input, sound and SwiftUI. Idle motion slows to 30 fps after 12 seconds, and rendering pauses when the scene is inactive or the draft is open.
- [Press.metal](Vela/Stage/Press.metal) animates the roll and tear and shades the materials. The three 1448 × 1086 illustrations are [dusk](Vela/Art/dusk.webp), [night](Vela/Art/night.webp) and [dawn](Vela/Art/dawn.webp). They were made for Vela with the built-in image generator using the [desktop portrait](../desktop/src/assets/icon.png) as character reference. Keep their 4:3 aspect ratio and top-left orientation when replacing the textures.
- The Barlow Condensed ExtraBold wordmark uses the desktop font, unpacked from WOFF2 under the [SIL Open Font License](Vela/Art/Barlow-LICENSE.txt). The three optional sound cues are bundled WAVs. To regenerate them, run `python3 ArtTools/Sounds.py` with the standard library.
