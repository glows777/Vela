# Run Vela Desktop

Electron desktop app hosting the Vela UI over the single-writer daemon (`connectRuntime()` + `daemon.mjs`).

Packaged macOS and Linux apps include the [terminal CLI](../../docs/cli.md#run-the-cli-from-desktop). Choose **Settings → General → Command line** to install or remove its optional launcher.

Open Inspector (⌘I on macOS, Ctrl+I on Linux) and select **Changes** to review a local Git session. Managed worktrees also offer **Branch changes**, including commits since the merge base. Click a checkout badge to open Changes directly. In a project’s Threads drawer, the badge opens that thread in Full view alongside its diff.

```sh
bun install
bun run desktop:dev
bun run desktop:check
bun run desktop:verify
bun run desktop:package
```

### Workspace history

Add a folder under **Sessions** to see its independent CLI and Desktop conversations. Project threads stay separate. The sidebar shows five recent sessions. **Show more** adds five at a time up to 20. Click the workspace count or **View all** to open history, search titles and messages, and filter by Desktop or CLI. Arrow keys select a result and Enter opens it. Use the row menu to rename or delete a session.

Switch to **Calendar** to browse by local message date. A conversation appears on every day it was active and counts once in each selected range. One dot means 1–3 conversations, two mean 4–9 and three mean 10 or more. Hover for the exact count. Filters update the dots. Opening a result shows the matching exchange. Select its sidebar row to return to the full conversation.

A first message gives a new session its initial title. A configured native Vela model can refine it once in the background. Existing unnamed conversations show their first user message without rewriting history. Unused blank sessions stay hidden until selected or drafted. Editing the first message keeps the original branch reachable. Deleting a session with draft text, attachments, a pending edit or saved history requires confirmation.

Press **Cmd+K** on macOS or **Ctrl+K** on Linux and Windows and type part of a message. The Messages group searches visible conversation text across Vela, Claude Code, Codex and pi. Choose **Current project** to restrict the results. Selecting a hit opens its session at the highlighted message. A resolved thread stays archived while you read, including after refresh. Sending a new message resumes the conversation.

In a local workspace, open **Engine and model** to choose Vela or an installed Claude Code, Codex or pi. The engine switcher stays hidden when only Vela is available. Use **Workspace Settings** to save a workspace default or **Project Settings** to set Main Session and Worker Threads defaults. Reopen the picker after changing a CLI installation. If a probe fails, fix the [local agent](../../docs/settings.md#local-agents) and choose **Retry**. A missing selection stays visible until you change it.

To adjust thinking effort, drag the level next to the model name left or right. Click it or run `/thinking` to see the available levels. Click a label, drag the slider, or use the arrow keys and press Enter. Escape discards a preview. To change the model and level together, open the model picker and apply both choices.

A conversation follows new messages and streamed replies while you are near the bottom. Scroll up to read earlier messages in place. **Jump to bottom** moves immediately to the newest message and resumes following the reply.

Run `VELA_DESKTOP_VERIFY_MESSAGE_SEARCH=1 bun run desktop:verify` for the focused Electron search journey or `VELA_DESKTOP_VERIFY_BRANCHING=1 bun run desktop:verify` for the branching and worktree journey. The default development verification runs both.

To exercise the packaged CLI and launcher with a disposable home, stripped PATH and mock model, run `bun apps/desktop/scripts/verify-terminal.ts apps/desktop/out/Vela-darwin-arm64/Vela.app` from the repository root. On Linux, pass the extracted `apps/desktop/out/Vela-linux-x64` directory. Use a writable, permanent app location and a graphical session.
