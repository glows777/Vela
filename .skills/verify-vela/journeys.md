# Journeys

One row per user-facing feature: how a user reaches it, how to drive it here, and what to check. Expected behavior lives in `docs/` (linked per section). Add a row when you add a feature; a row is only evidence for a change once you have driven it again.

`REPO`, `H`, `RUN` and `VERIFY_MODEL` are as in [SKILL.md](SKILL.md). `faux` means a scenario file passed as `VERIFY_MODEL=faux:/abs/file.json`. `bun run verify:journeys` drives every offline script below through one helper run, reports each failing script and exits non-zero; `github-setup-journey.ts` needs a registry and stays out.

For the packed GitHub setup journey, the normal registry must be reachable for external dependencies. In a proxy-only environment, pass only the installation proxy settings explicitly through the isolated helper:

```sh
$H exec $RUN github-setup env \
  "VERIFY_INSTALL_HTTP_PROXY=$HTTP_PROXY" \
  "VERIFY_INSTALL_HTTPS_PROXY=$HTTPS_PROXY" \
  "VERIFY_INSTALL_NO_PROXY=$NO_PROXY" \
  bun "$REPO/.skills/verify-vela/scripts/github-setup-journey.ts"
cp -r "/tmp/vela-verify/$RUN/work/github-evidence" "/tmp/vela-evidence/$RUN/"
$H cleanup $RUN
```

The script adds these settings only to `bun install`, not the CLI. It serves the unmodified `@glows777/vela` release tarball using the consumer-smoke scoped registry pattern and installs `@glows777/vela` as the sole direct dependency. `--prepare-only` checks build, pack and installation without running setup. Preserve failed run evidence before cleanup too.

## Tools and the TUI ([tools](../../docs/tools.md), [cli](../../docs/cli.md))

| Feature | Drive | Check |
|---|---|---|
| GitHub setup (packed CLI) | `exec $RUN github-setup bun $REPO/.skills/verify-vela/scripts/github-setup-journey.ts`; copy `/tmp/vela-verify/$RUN/work/github-evidence/` to `/tmp/vela-evidence/$RUN/` before `cleanup $RUN` | Builds and packs `@glows777/vela` through the release packer, installs a fresh tarball outside the workspace, and runs setup twice through a stateful `gh` stub with a valid active account and expired inactive account: empty user settings and default port 8787, one hook, persistent secret absent from output, mode 0600, correct printed settings path, no auth.json, missing-input exit 2. Launches a Bun fixture script importing `startDaemonServer()` from the installed `@glows777/vela` package with a fixture channel and faux model, subscribes, sends a real signed local webhook using the saved secret, observes its reply, and checks SIGTERM exit 0/closed port. No real GitHub mutations, credentials, tunnel or provider; dependency installation may need registry access. |
| First-run model setup | `npm pack` and install the current CLI into a fresh temporary project; use an empty HOME and VELA_DIR, run `vela` in a terminal with a faux provider, complete setup and send a first prompt; rerun `vela setup` | Verification occurs before saving; displayed paths match the files written; the first prompt receives an answer; retaining the configuration leaves files unchanged. Report a faux provider as such, not as a live credential check. |
| Terminal session status | Run the built `vela` command from a Herdr shell with an isolated `VELA_DIR` and an offline model. Check `hc get <terminal-id>` before, during, and after a prompt and after Ctrl+D. Run `bun test test/e2e/tui-program-status.test.ts` for the PTY scenarios. | Herdr reports `app=vela` and `idle`, `working`, then `done`, and clears the pane on exit. The PTY scenarios cover waiting, continuation, cancellation, failure, session switching, split replies with keys, no reply, and print and JSON modes. |
| edit | `send "test edit"`, `wait 'Successfully replaced'` | Diff `-1`/`+1`, an `[audit] edit → sample-data.txt` line, `grab sample-data.txt` line 1 ends `(updated)` |
| list / read / bash | `list files`, `read a.txt`, `test bash` | `a.txt` in the `ls` output; the fixture text; `Hello from bash!` |
| Parallel tools | `send "test parallel"`, `wait 'parallel-2'` | Three `bash` calls (`ls` and two echoes), no error |
| Interrupt | `send "test loop"`, then `keys Escape` while `Esc to interrupt` shows | `Interrupted`, the editor takes input, `doctor` still OK |
| Steer / queue | During `test loop`: `send "STEER"`; type text then `keys M-Enter` | `Steering:` / `Follow-up:` lines. `wait` does not return while `Esc to interrupt` is showing, so snap during the run. The steer reaches the model after the current step. Esc puts queued text back in the editor |
| `!cmd` | `send '!echo HI'`, `wait '^ HI'` | `$ echo HI` and its output; `!!cmd` runs without sending |
| Thinking level | `keys BTab` | The footer level changes (`medium` → `high`) |
| Tool selection | `run $RUN t -t read -p "read a.txt"`; `-p "list files"` with the same flag | The read works; the list fails because the tool is off |
| grep / find | `run $RUN g --tools +grep,+find -p "test grep"`, same for `test find` | With `rg` and `fd` on PATH, `test grep` searches `src` and the seeded work directory reports that path was not found. `test find` reports no matches. Without those binaries, `VELA_OFFLINE=1` makes the tool say they are not installed |
| CLI image / text attachments | `run $RUN image --mode json @/abs/shot.png "Describe this"`; repeat with `@~/shot.png`, screenshot narrow-space names, two images, BOM/empty text, a slash command, image-only input, and a missing path | Image content by header (also with a misleading extension). A PNG whose longest side is over 2000px is delivered as JPEG. A small PNG stays `image/png`. Escaped absolute filename references in attachment order, BOM stripped and empty text skipped, attachments on the first prompt only. Slash commands show an ignored-attachment notice. A missing file exits 1 before a model request |
| TUI clipboard image / text | Copy a fixture image to an isolated system clipboard, `launch $RUN`, type a request, `keys $RUN C-v` (Windows: Alt+V), wait for the inserted path, then submit; faux model calls `read`. Repeat with multiline clipboard text and delayed reads | Private temp file contains the image, request carries tool image content, history shows `[image …]` without base64; text fallback inserts at the cursor without submitting; Enter/Alt+Enter remain independent of a pending read; ordinary bracketed text paste works; temp file removed on exit. Report mocked clipboard separately when a system clipboard is unavailable |
| TUI image history | `launch $RUN @/abs/shot.png "Describe this"`, then quit and `launch $RUN -c` | Initial and resumed user history shows a short image placeholder, including image-only prompts; tool images also use placeholders; no base64 on screen |
| SDK compatibility warning | `$VELA_DIR/config.json` names a `providers` entry with an `openai-responses` provider at `http://127.0.0.1:4717/v1`, `apiKey: "test"`, and model `deepseek-flash`; `work/stub.ts` runs `Bun.serve` on that port answering `responsesReply()` from `test/support/responses.ts`; `work/records.ts` registers a `jsonSchema` tool using `propertyNames` (import `jsonSchema` and `defineJsonSchemaTool` by absolute `$REPO` path). Start the stub with `exec $RUN stub sh -c 'nohup bun stub.ts >stub.log 2>&1 & echo $! > stub.pid'`, then `VERIFY_MODEL=compat/deepseek-flash launch $RUN -e records.ts`, `send "Read the records"` and a second prompt; also `run $RUN p -e records.ts -p "Read the records"` and `run $RUN j -e records.ts --mode json "Read the records"`; stop it with `exec $RUN stop sh -c 'kill $(cat stub.pid)'` | The notice `AI SDK Warning (compat.responses / deepseek-flash): … "JSON Schema propertyNames" …` appears in the chat log with the layout intact, and the second prompt does not repeat it. Print stdout is only the answer; JSON stdout has no warning; both keep it on stderr. The provider is a local stub, not a live endpoint |

## Non-interactive modes ([cli](../../docs/cli.md), [json](../../docs/json.md))

| Feature | Drive | Check |
|---|---|---|
| Agent failures | Replay `test/fixtures/scenarios/bad-key.json` through `run … -p hello`, `run … --mode json hello`, and TUI `launch` / `send`; run an SDK/channel faux failure | Raw `401 Invalid API key` stays visible; text surfaces add one API-key hint, JSON `run_finished.errorKind` / SDK `agent_end.errorKind` is `auth`, print exits 1; no new retry or event |
| `-p` | `run $RUN p -p "list files"` | exit 0; stdout is only the answer; empty stderr with no optional services configured |
| Piped stdin | `echo ctx \| $H run $RUN --stdin pipe -p "list files"` | Same answer, exit 0 |
| `--mode json` | `run $RUN j --mode json "list files"` | Line 1 `{"type":"session",…}`, then v0.9 `RuntimeEvent` / `StreamDeltaEvent` lines including `tool_finished` and `run_finished` |
| Retired commands (`serve`, `--mode rpc`) | `run $RUN r --mode rpc hi` and `run $RUN s serve` | exit 2 with migration guidance pointing to `vela daemon` and `connectRuntime()` |
| `--version`, `--help` | `run $RUN v --version` | stdout, exit 0 |
| `vela daemon` | `run $RUN d1 daemon start`, `run $RUN d2 daemon status`, `run $RUN d3 daemon stop` | `start` & `status` report the same resident PID and `vela.sock`; `stop` stops cleanly |

## Sessions ([sessions](../../docs/sessions.md))

| Feature | Drive | Check |
|---|---|---|
| Persist / continue | `run … -p "list files"`, then `run … -c -p "read a.txt"` | One session in `$VELA_DIR/vela.db` holding both prompts |
| `--session <id>` | Existing id, then a new id | Appends to it in `$VELA_DIR/vela.db`; a new id creates a new session row |
| `--fork <id>` | `run … --fork <id> -p hi` | A second session in `$VELA_DIR/vela.db`; the original is unchanged |
| `--export <id> <out.html>` | `run …` | exit 0, the HTML holds the conversation |
| `--no-session` | `run … --no-session -p "list files"` | No new session, message, or `usage_records` rows persisted in `$VELA_DIR/vela.db`. `/status` says `in-memory (not saved)`. |
| `-r` picker | `launch $RUN -r`, `keys Down Enter` | The list shows names, ids, message counts; Enter opens that session |
| `/tree`, `/fork`, `/clone`, `/new`, `/name x` | In the TUI | `/tree` marks `← current`; `/fork` puts the chosen message back in the editor in a new session; `/name` changes the footer |
| `/compact` | Several turns, then `send "/compact"`, `wait 'compacted'` | `[context] Manually compacted …`; too small a session says so |
| Exit | `keys C-d` with an empty editor | `doctor` reports `vela exited`; the session file is complete |

## Commands ([cli](../../docs/cli.md))

| Feature | Drive | Check |
|---|---|---|
| `/status` | `send "/status"`, `wait '\[status\]'` | Session, path (`not written yet` before the first save, `in-memory` with `--no-session`), model, context, usage matching the footer |
| `/usage`, `/cache off` | Two turns, then `/usage` | Input / cache write / cache read / output and a hit rate; `/cache off` stops cache reads |
| `/context` | `send "/context"` | Category breakdown (system prompt, tools, memory, skills, messages) |
| `/hotkeys`, `/hooks`, `/channel`, `/extensions` | One each | A block per command; no model call |
| `/model`, `/login` | `send "/model"`; `send "/login"` | Offline `/model` explains there are no models; `/login` lists anthropic / openai / openrouter (Esc to leave) |
| Unknown flags | `run … --thinking huge -p hi`; `run … --model nope/x -p hi` | exit 2 with usage; exit 1 naming the available providers |

## Extensions, project trust, skills ([extensions](../../docs/extensions.md), [settings](../../docs/settings.md))

| Feature | Drive | Check |
|---|---|---|
| Extension tool | faux `hello-tool_greet`; `run … --mode json -e $PWD/examples/extensions/hello-tool.ts "x"` | `tool_finished` result `Hello, Liam!` |
| Extension command | `run … -e $PWD/examples/extensions/todo-command.ts -p "/todo buy milk"` | `Added: buy milk` |
| `--no-extensions` | The greet faux with `--mode json --no-extensions` and no `-e` | The tool is unavailable and the available-tools list has no built-ins. `-e` still loads beside this flag, so the hello-tool run is the wrong check |
| Project trust | Put `.vela/extensions/x.ts` or `.skills/<name>/SKILL.md` in `work/` | `-p` skips it with a `[trust]` note on stderr; `--approve` loads it; the TUI asks `(y/N)` |
| Skills | Trusted `.skills/demo/SKILL.md`, then `/skill` and `/skill:demo` | Listed with its description; `/context` counts skill tokens |
| Context files | `AGENTS.md` in `work/` and `home/AGENTS.md` | Startup shows `[context]` with `AGENTS.md` and `$VELA_DIR/AGENTS.md`. `/status` lists the same paths after `Context files:`. `--no-context-files` shows neither. |
| System prompt | TUI `/context`; `run … sp --system-prompt "You are Exact." -p hi`; trusted `work/.vela/SYSTEM.md` with `--approve` and without it; SDK script printing `(await runtime.sessions.inspect(session.id, { previewPrompt: true })).promptSnapshot?.systemPrompt` for the default tools, `tools: ['read','bash']`, `systemPrompt` and a `before_agent_start` `{ systemPrompt }` | `/context` counts the prompt. `<tools>` names only the session's tools and `<rules>` only their guidelines, so a narrow selection never mentions `edit`, `write`, `tool_search` or their rules; `<docs>` points at `packages/vela/docs`. `--system-prompt` and `SYSTEM.md` become the first text and drop `<tools>`, `<rules>` and `<docs>` while `<addendum>`, `<cwd>` and `<env>` stay; an untrusted project's `SYSTEM.md` gets the `[trust]` note. A handler's `{ systemPrompt }` is that turn's request, later handlers see it, and the next turn is built again. |

## Built-in extensions ([built-in-extensions](../../docs/built-in-extensions.md), [mcp](../../docs/mcp.md))

| Feature | Drive | Check |
|---|---|---|
| Hub execution tools (SDK, Lark faux) | `exec $RUN hub-tools bun $REPO/.skills/verify-vela/scripts/hub-tools-journey.ts`: a real Lark gateway with `fakeLark()` and a router model | The group session's tool list has `bash`, `write`, `edit`, `background_output` and `background_stop`, and neither `background_start` nor `wait_for_input`; a one-step `bash` runs there without opening a topic; `bash` with `run_in_background` lets the group answer another message, then its exit arrives as a reply to that person's message with the output; a longer request still opens one topic with the same tools; a DM keeps its execution tools and gets no background tools |
| Background commands (CLI) | Faux scenario `[bash({command: 'seq 1 20000; sleep 3', run_in_background: true}), text "Started the check.", text "The command finished."]`; `$H launch $RUN` with `VERIFY_MODEL=faux:<scenario>`, then `send` "start a slow check" | The `bash` tool row shows `Command running in background with ID: bg-1.`, the first answer appears while the command still runs, and about three seconds later the exit delivery starts its own turn whose answer (`The command finished.`) appears without a second prompt; that delivery names `Full output: <path>`, and `read` on it returns line 1 of the 20,000-line log. Screens in `background.txt` |
| Ctrl+B / `/tasks` | Faux scenario `[bash({command: 'seq 1 3; sleep 30'}), text "Still working.", text "The command finished."]`; `$H launch $RUN` with `VERIFY_MODEL=faux:<scenario>`, `send` "start a slow check", then `keys` `C-b` once the tool row is up (under tmux's prefix: `C-b C-b`), `snap ctrl-b-row`; `send` "/tasks", `snap tasks-running`; `send` "/tasks stop bg-1", `snap tasks-stopped`; repeat with a command that exits on its own for the delivery turn, then `send` "/tasks" and `send` "/tasks stop nope" | The row settles as `Command was manually moved to the background with ID: bg-1.` in the success color while the run continues and the editor still takes text; the footer reads `1 background task · bg-1` and disappears when the job ends; `/tasks` lists `bg-1 · running` with the command head and tail, `/tasks stop bg-1` prints `bg-1 · stopped` with the final tail, after the exit delivery `/tasks` says `No background tasks`, and an unknown id prints the existing `Unknown background command …` wording. Ctrl+B with nothing running says `No foreground command to background`. Screens in `ctrl-b-row.txt`, `tasks-running.txt`, `tasks-stopped.txt`, `tasks-empty.txt` |
| MCP | `home/config.json` → `{"mcpServers":{"echo":{"command":"bun","args":["$PWD/test/fixtures/mcp-echo-server.ts"]}}}`; faux `tool_search` then `mcp__echo__echo` | `Loaded 1 tool`, then the echoed text |
| memory | faux `memory` with `{"action":"save",…}`, then a second prompt in that `--mode json` run | `Saved to memory: …` and the file under `home/projects/*/memory/`. The second prompt's `message_start` events are the user text, then `custom.customType` `memory` with `display` false. That index is now the last user message |
| web_fetch | Serve a page locally (`python3 -m http.server`), faux `web_fetch` with its URL | The page as Markdown |
| Retry | `-p "test retry"` | `Retry succeeded!` after two 429s |
| Provider error | faux `{"error":"400 Bad Request: …"}` | exit 1, the error on stderr |

## SDK ([sdk](../../docs/sdk.md), [channels](../../docs/channels.md))

Tool selection and confirmation: `exec $RUN tools bun $REPO/.skills/verify-vela/scripts/tool-selection-journey.ts` loads the example extension, verifies supplied-UI accept/decline and headless reason propagation with real file side effects, and rejects tools excluded by both an allowlist and modifiers. The model is faux.

| Feature | Drive | Check |
|---|---|---|
| Examples | `exec $RUN ex bun $PWD/examples/sdk/01-minimal.ts` (01–04) | Each exits 0 |
| Your own script | `work/consumer.ts` importing `$REPO/packages/vela/src/index.ts` and `$REPO/packages/vela/src/testing/index.ts`, run with `exec`; recipes in [core.md](core.md) | Whatever the change promises, with its edge cases |
| Memory dream availability and merge races | `createRuntime()` (built-in memory enabled) with faux: 20 turns with `tools: ['-memory']`, then `/dream`; separately save two notes, gate the dream model while another session changes only the merge destination description, then retry `/dream`; also try deleting a duplicate while its read-only destination changes | A session without the memory tool creates no inbox or generate call and receives a clear manual refusal. A conflicting batch changes no note, preserves the source and every inbox turn, and reports the conflict. Retry from fresh notes preserves both facts and the live description, clears the consumed inbox, records both model calls and leaves conversation messages unchanged. |
| Memory dream retry cadence | `createRuntime()` (built-in memory enabled) with faux: fail automatic dream after 20 turns, send five more turns, inspect `/memory`, then manually `/dream`; separately return one JSON-fenced response | Only one automatic model call across the 25 turns, explicit failed status, intact inbox and conversation; manual retry calls immediately. A valid fenced response succeeds through the same schema and operation checks. |
| Channels | `ChannelAdapter` (`createLarkChannelAdapter()` or custom `runtime.registerChannel()`): one shared session per chat | Multiple senders share the bound chat session and can read workspace files |
| Public channel runtime | `exec $RUN runtime bun $REPO/.skills/verify-vela/scripts/channel-runtime-journey.ts` | Durable admission while preparation is held, Stop and stale run IDs, later queued human input, detached channel-scoped snapshots, saved status observation without another hub model call. No Local HTTP transport is claimed in this journey |
| Desktop Electron acceptance | `cd $REPO && bun run desktop:verify` | Built Electron main Runtime bridge (`openAvailableHost`, `DaemonLarkHost`), `journeyOne`–`journeyFive`, `restartJourney`, `firstRunJourney`, `larkJourneys`, `larkOffJourney`, `groupDiscoveryJourney`. |
| Channel host | `exec $RUN host bun $REPO/.skills/verify-vela/scripts/channel-host-journey.ts` | Per-channel Lark/Runtime snapshots, owned-topic submission and waiting/status, idle routine create/list/cancel, exact Stop preserving queued input, and disposal. |
| Lark prompt cache across input kinds | `exec $RUN wake bun $REPO/.skills/verify-vela/scripts/wake-kind-journey.ts`: real Lark extension, gateway and adapter with `fakeLark()`, a faux model with prefix caching and the real usage ledger. One group session woken by a person's message, untagged discussion, a note through `channel.submit` and a person again | Every request carries the same `<channelGroup>` bytes; the untagged input starts with its marker, the note keeps its own prefix and the later person message has none; each wake in `.vela-data/usage/requests.jsonl` reads at least the previous wake's written prefix. Exits 1 on main |
| Lark channel journeys | `exec $RUN lark bun $REPO/.skills/verify-vela/scripts/lark-journeys.ts` (up to about 2 minutes, exits 1 if a check fails; see [the script](scripts/lark-journeys.ts)). It drives the real extension and gateway with `fakeLark()` / `larkEvent()` from `test/support/lark.ts` and a router faux model; adapt it for the change you made | Below, one row per journey; the script prints one line per check |
| Lark topic handoff | Top-level @ "investigate …": the channel session calls `session_start`; the topic session does the work | One topic opened; `OnIt` replaced by `DONE`; one progress card created and patched; the topic result @-mentions the requester |
| Lark topic replies without @ | Another member replies in the topic without mentioning the bot | The topic session answers and @-mentions that member; no new topic |
| Lark group workspace | The topic task writes a file | The file lands in `<VELA_DIR>/channels/lark/<safeChatId>/workspace/`, not in the Vela cwd |
| Lark untagged top-level chatter | Unmentioned group message ("lunch at 12?") with the default `readUntagged`. The script then sends a passive message the model answers in text | `skip_reply` sends nothing. Text after that tool can add `OnIt`, and the silent finish removes it with no `DONE`. A text answer that is sent gets `OnIt`, then `DONE` |
| Topic ↔ group hand-off | `exec $RUN handoff bun $REPO/.skills/verify-vela/scripts/handoff-journeys.ts`: two top-level @ requests open topics B and A; A calls `session_message` for B; then a top-level @ "status?" | Two topics; A's first input has the brief and Alice's message verbatim; three visible replies and no forward or note text in Lark; B's input is the `Message from Vela's topic …` note; the group's next request carries the status lines (finished lines and the A → B hop) with no model call when the topics finished |
| Lark topic overview | Top-level @ "list topics" | `session_list` returns the topic with requester and state from the durable directory |
| Lark routines | In the topic: @ "remind me in a minute" (`timers` create with a deployment-local `at`), then `!timers` without @; dispose before the due time, wait past it, start a new Vela on the same dataDir | Create returns the timezone and next local run; `!timers` lists it with zero model calls; after restart the reminder arrives once in the topic, @-mentions the creator, the model input says `late by …`, and `timers` in `vela.db` marks/clears the one-off |
| Workspace file delivery | `exec $RUN files bun $REPO/.skills/verify-vela/scripts/channel-file-journey.ts` | Scripted faux model requests a relative report path and a missing file in one topic. Verify the attachment bytes, one ordinary reply for the error, completed runs and stable tool/system prefixes. For live acceptance in the authorized group, open a report and a patch, inspect the inline PNG, and request a missing and oversized file. |
| Lark attachments | SDK with the Lark extension and fake resource streams: deliver a DM image, a group image followed by @text, a file, traversal filename, a file above 20MB and audio | Image request data, four-image history bound, actual saved file and its absolute path, directory containment, too-large and unsupported replies. Lark transport and provider remain fake |
| Lark restart recovery | Isolated SDK/faux process with fake Lark transport: save a topic input, SIGKILL only that subprocess, then start a second process on its dataDir; also kill during preparation and after answer save | Continuation notice then answer/Stop card; unsaved input asks for resend with no model call; saved final answer is delivered; list/forward retains topic identity; no writes for unowned untagged topics. Real Lark service remains unverified |
| Lark topic commands | Isolated SDK/faux with fake Lark: send `!stop` and `!restart` with/without mentions; restart an active and idle topic; send the next input without a mention; repeat after reopening the same dataDir | Stop retains history; Restart archives the old ID without an automatic model call; next input uses a new ID and full topic history; stale Stop cannot affect it; current controls still work; no writes for unowned unmentioned commands |
| Lark topic status | Isolated SDK/faux with scripted usage in two topics and another group, plus a summary; query `!status` with/without mentions while active and idle; reopen the same dataDir and use `!restart` | Status makes no model call or steer/stop; model/context and exact topic/group totals are visible; ledger only appends and totals survive restart/generation changes; unpriced requests and coverage limits are explicit |
| Lark run controls | Runtime with `createLarkChannelAdapter({ transport: fake })` and faux model (`exec $RUN lark bun $REPO/.skills/verify-vela/scripts/lark-journeys.ts`); hold a tool, deliver a second @, then deliver real-shaped `card.action.trigger` bodies through the captured transport handler | Card arrives during the tool; no click / Queue keeps ordered answers; Steer sends one combined reply with both names; Stop confirms and cancels pending steers without losing default-queued messages; wrong-chat, non-owner-DM, repeated and stale callbacks do nothing; saved history survives restart. Only the Lark transport and model are fake |
| SDK / daemon image input | `runtime.prompt(sessionId, { text, attachments })` or `runtime.steer(sessionId, text, images)`; use `test/fixtures/images/wide.png` for resize | Provider gets image content; normalized inline history persists; non-vision fallback changes only the request |
| Tool images / provider transport | SDK `06-tool-images.ts` with wide.png; CLI `--mode json` with faux read scenario; offline real-provider request captures | read and MCP reach model as images; native Anthropic/Responses tool blocks, Chat images after all tool results; history survives resume and keeps native details |
| Packaging | `bun run build && bun run smoke:consumer` | Passes in empty Node and Bun projects (needs `fd`) |

## External events ([channels](../../docs/channels.md))

External event SDK: run `exec $RUN events bun $REPO/.skills/verify-vela/scripts/event-journeys.ts` in an isolated fixture. The real SDK/gateway and fake Lark transport create a subscription, reject an announcement and a directory admission write while old-human replies remain available (diagnostic only; no reply or model call), then publish command-looking untrusted data, check the real reply anchor, clean up final subscriptions, normalize CLI/SDK default targets and reject publication outside the channel lifecycle. There is no HTTP or live webhook in this journey.

GitHub topic setup: run `exec $RUN github-topic bun $REPO/.skills/verify-vela/scripts/github-topic-journey.ts`. A simulated PR creation tool returns repository metadata; the real SDK persists the exact subscription for that topic, receives a signed loopback closure, replies to the original topic and removes its final subscription. Save `work/topic-*.json` and `work/topic-data/` before cleanup. The model, PR creation tool and channel transport are simulated; no live GitHub, tunnel or Lark verification is implied.

GitHub/generic ingress: run `exec $RUN webhooks bun $REPO/.skills/verify-vela/scripts/webhook-journeys.ts`. Real local HTTP and HMAC feed the real GitHub adapter/queue/storage; a faux model and fake Lark transport verify topic wake, wrong signature, concurrent duplicate, full-body echo filtering, untrusted command text, a submitted review waking with its review id and inline-comment endpoint, an unmapped `pull_request_review_comment` delivery logging one debug line and starting no turn, a group subscribing once to `#issues`, an omitted or empty `issueLabels` list accepting Issue opens, closes, labels and ordinary comments with HTTP 202 and no model turn, a `to:vela` list waking a labeled Issue and its ordinary comment, an unlabeled Issue starting no turn, an all-of filter waking only assigned-and-ready Issues and ignoring unrelated labels, and a PR comment staying in its PR topic, final PR cleanup that keeps the feed, list/remove of the group feed, and closed port after dispose. The same journey uses openssl + curl for generic HMAC input, verifies its fixed namespace and independent delivery IDs, and keeps the original Lark topic. Live tunnels/webhooks and replacing a real polling routine require deployment authorization and credentials, and remain unverified offline.

## Not reachable offline

Say so in the report instead of counting these as verified: real providers and `/login` OAuth, `web_search` (needs a Tavily or Serper key), and live Lark permissions, callback delivery, card rendering, mention notifications and on-time routine delivery in the deployment timezone (need app credentials and a running deployment). The SDK can drive `LarkChannelAdapter` and `DaemonLarkHost` offline with a fake transport; that does not verify Lark's service.

### Lark setup

Run `vela setup lark` in an interactive terminal. Confirm the checklist marks card callback unverified, the secret input is masked, and cancel leaves settings unchanged. With a fresh real app and group, validate credentials, mention the bot, confirm the group only after reading the full-tool-access warning, and check the connection message. Offline fake transport does not verify live platform permissions.
