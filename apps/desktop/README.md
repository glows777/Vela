# Run Vela Desktop

Electron desktop app hosting the Vela UI over the single-writer daemon (`connectRuntime()` + `daemon.mjs`).

Released macOS and Linux apps include the [terminal CLI](../../docs/cli.md#run-the-cli-from-desktop). Choose **Settings → General → Command line** to install or remove its optional launcher.

Open Inspector (⌘I on macOS, Ctrl+I on Linux) and select **Changes** to review a local Git session. Managed worktrees also offer **Branch changes**, including commits since the merge base. Click a checkout badge to open Changes directly. In a project’s Threads drawer, the badge opens that thread in Full view alongside its diff.

```sh
bun install
bun run desktop:dev
bun run desktop:check
bun run desktop:verify
bun run desktop:package
```

Development, `bun run desktop:preview` and double-clicking a locally packaged app all select [Vela Dev](../../docs/cli.md#development-and-verification). The release job sets `VELA_DESKTOP_RELEASE=1` for Forge packaging. Forge start ignores it. Development packages have a separate macOS bundle ID and cannot install a launcher over the released CLI.

For a focused macOS isolation check, build the local package and run `bun apps/desktop/scripts/verify-isolation.ts apps/desktop/out/Vela-darwin-arm64/Vela.app /path/to/unpacked/npm/package`. Use a trusted unpacked 0.12.x Vela release. The script copies its code into a temporary fixture, uses the checkout's dependencies and runs a faux background job alongside Dev and two Test apps. It also checks linked worktrees, rebuilds, reconnect and schema upgrades. Verification passes `VELA_TEST_ROOT` to its child processes with a disposable HOME and `VELA_DIR` inside the root. Keep that variable local to the test process.

### Workspace history

Add a folder under **Sessions** to see its independent CLI and Desktop conversations. Project threads stay separate. The sidebar shows five recent sessions. **Show more** adds five at a time up to 20. Click the workspace count or **View all** to open history, search titles and messages, and filter by Desktop or CLI. Arrow keys select a result and Enter opens it. Use the row menu to rename or delete a session.

Switch to **Calendar** to browse by local message date. A conversation appears on every day it was active and counts once in each selected range. One dot means 1–3 conversations, two mean 4–9 and three mean 10 or more. Hover for the exact count. Filters update the dots. Opening a result shows the matching exchange. Select its sidebar row to return to the full conversation.

A first message gives a new session its initial title. A configured native Vela model can refine it once in the background. Existing unnamed conversations show their first user message without rewriting history. Unused blank sessions stay hidden until selected or drafted. Editing the first message keeps the original branch reachable. Deleting a session with draft text, attachments, a pending edit or saved history requires confirmation.

Press **Cmd+K** on macOS or **Ctrl+K** on Linux and Windows and type part of a message. The Messages group searches visible conversation text across Vela, Claude Code, Codex and pi. Choose **Current project** to restrict the results. Selecting a hit opens its session at the highlighted message. A resolved thread stays archived while you read, including after refresh. Sending a new message resumes the conversation.

If you have an installed agent and no Vela model, choose **Continue with installed agent** on the setup screen. In Quick chat, open **Engine and model**, choose your agent and click **Apply** before sending. The agent uses its own sign-in. This leaves your defaults unchanged. You can set up Vela later in **Settings → Models**.

In a local workspace, open **Engine and model** to choose Vela or an installed Claude Code, Codex or pi. The engine switcher stays hidden when only Vela is available. Use **Workspace Settings** to save a workspace default or **Project Settings** to set Main Session and Worker Threads defaults. Reopen the picker after changing a CLI installation. If a probe fails, fix the [local agent](../../docs/settings.md#local-agents) and choose **Retry**. A missing selection stays visible until you change it.

To adjust thinking effort, drag the level next to the model name left or right. Click it or run `/thinking` to see the available levels. Click a label, drag the slider, or use the arrow keys and press Enter. Escape discards a preview. To change the model and level together, open the model picker and apply both choices.

While Codex or Claude Code is working, **Waiting for response…** means no activity has arrived yet. **Thinking…** appears when the agent reports reasoning. Expand it to read a summary when the agent provides one.

If the agent accepts a follow-up while it is working, Desktop shows the answers together in order. Each part keeps its own **Fork** action when the agent supports that fork point. A queued message starts a separate turn.

A conversation follows new messages and streamed replies while you are near the bottom. Scroll up to read earlier messages in place. **Jump to bottom** moves immediately to the newest message and resumes following the reply.

Run `VELA_DESKTOP_VERIFY_MESSAGE_SEARCH=1 bun run desktop:verify` for the focused Electron search journey or `VELA_DESKTOP_VERIFY_BRANCHING=1 bun run desktop:verify` for the branching and worktree journey. The default development verification runs both.

To exercise the packaged CLI and launcher with a disposable home, stripped PATH and mock model, run `bun apps/desktop/scripts/verify-terminal.ts apps/desktop/out/Vela-darwin-arm64/Vela.app` from the repository root. On Linux, pass the extracted `apps/desktop/out/Vela-linux-x64` directory. Use a writable, permanent app location and a graphical session.

## Signed Desktop releases

Each `desktop-vVERSION` release carries `desktop-update.json`. The public releases list supplies candidate tags only. Desktop selects the highest newer version on its channel and checks the signature, tag, channel and exact platform layout. A cached highest verified version can reject a stale index or manifest. A missing or invalid manifest fails the check. Retry the check after the release is available.

The envelope contains a UTF-8 JSON string `payload` and a base64 Ed25519 `signature` over its exact bytes. Schema 1 signs the Desktop version, channel, required bundled Core version and daemon protocol, plus the platform, architecture, format, version-specific GitHub download URL, byte length and SHA-256 of each asset. Verify the archive against this metadata before extraction. The two update archives contain `Vela.app/` on Apple Silicon and `Vela-linux-x64/` on Linux. The macOS DMG is also covered.

### Release owner setup

Protect `desktop-v*` tags and restrict the `desktop-release` environment to reviewed Desktop tags with required approval. Enable immutable releases. Keep secrets in that environment and out of pull request jobs, local configuration, logs and the repository. Manual retries must select the existing tag as both the workflow ref and the tag input.

| Input | Source and format |
| --- | --- |
| `VELA_DESKTOP_UPDATE_PUBLIC_KEY` | Repository variable, base64 Ed25519 SPKI DER, pinned by Vite at build time |
| `VELA_DESKTOP_UPDATE_PRIVATE_KEY` | Signing step secret, matching base64 PKCS#8 DER |
| `VELA_APPLE_TEAM_ID` | Repository variable, expected Developer ID team |
| `VELA_MAC_CERTIFICATE`, `VELA_MAC_CERTIFICATE_PASSWORD` | macOS step secrets, base64 Developer ID Application PKCS#12 and its password |
| `VELA_APPLE_API_KEY`, `VELA_APPLE_API_KEY_ID`, `VELA_APPLE_API_ISSUER` | macOS step secrets, base64 App Store Connect team key file (.p8), key ID and issuer UUID |

Distribute the first trusted build manually through the DMG and Linux archive. Authenticate the initial Linux download with an independently obtained public key. A key change needs a trusted transition build or a fresh manual install. The feed cannot supply a new trust anchor.

The macOS job signs with hardened runtime in a temporary keychain, checks the identity, notarizes and staples the app, and checks the extracted archive. It signs, notarizes and staples the DMG separately. After both packaged checks, the publisher signs all three downloads and verifies the draft by downloading them again before publication. Retry a failed draft using the same tag. A published retry verifies the existing bytes without replacing them. Investigate any published mismatch and issue a new version.

### Offline checks

Run `bun test apps/desktop/test/update-feed.test.ts` from the repository root after `bun install --frozen-lockfile`. Desktop CI runs these tests through `bun run desktop:check` on macOS and Linux. The fixtures use ephemeral keys and fake transports. Development and PR builds need no signing inputs. Their macOS ad-hoc signatures only support local packaging checks. Production validation still requires Apple services, signed packages and an approved release run.

To verify a downloaded release from its tagged checkout, set `TAG` and the independently trusted `VELA_DESKTOP_UPDATE_PUBLIC_KEY`, then run `bun apps/desktop/scripts/update-feed.ts verify <directory>` with the manifest and all three assets in that directory.
