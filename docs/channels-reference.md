# Channels reference

This page is for building on the channel interface: writing a channel, the gateway lifecycle, custom Lark transports and SDK host access. To run Vela in a group chat, see [Channels](channels.md).

## SDK host access

An embedded SDK host uses `createRuntime()` (or connects to `vela daemon` via `connectRuntime()`) and interacts with registered Runtime channels through `runtime.channels`:

```ts
import { createLarkChannelAdapter, createRuntime } from '@glows777/vela'

const runtime = createRuntime({ agentDir })
await runtime.ready()
await runtime.registerChannel(createLarkChannelAdapter(larkOptions))
await runtime.recover()

const channels = await runtime.channels.list()
const chats = await runtime.channels.chats('lark')
const off = runtime.events.subscribe((event) => handleRuntimeEvent(event))
off()
await runtime.dispose()
```

`runtime.channels` provides JSON-serializable host operations (`list`, `setEnabled`, `chats`, `subscribe`), while `runtime.timers`, `runtime.bindings`, `runtime.sessions`, and `runtime.events` manage scheduling, channel bindings, sessions, and live delta/status streams uniformly across CLI, daemon, and SDK hosts.

### Connection state

`runtime.channels.list()` and channel status events expose live adapter state (`{ channel, enabled, status, chats }`). Initial, stopped, and unconfigured adapters report disconnected state until startup completes cleanly.

### Lark groups and visible history

With `createLarkChannelAdapter(options)` registered on `LocalVelaRuntime` via `await runtime.registerChannel(adapter)` (or hosted by `vela daemon`), hosts query configured groups via `runtime.channels.chats('lark')`, inspect channel-backed sessions via `runtime.sessions.list()`, and read history via `runtime.sessions.messages(...)`. Live updates stream over `runtime.events.subscribe(...)` and `runtime.events.subscribeDeltas(...)`.

Persisted assistant replies carry the run's structured `thinking` and tool-call/result content plus its `delivery` receipt (`channel`, `externalMessageId`, `outboxId`, `sentAt`), and user rows carry any `clientMessageIds` passed to `runtime.prompt(...)` or `runtime.steer(...)`.

## Writing a channel

Register a `ChannelAdapter` with `await runtime.registerChannel(adapter)`. The adapter types are exported by `@glows777/vela`, and [echo-channel.ts](../examples/extensions/echo-channel.ts) gives a minimal runnable example. Enforce chat allowlists before calling `ctx.ingest(...)`: admitted messages share their project/session transcript and tools.

| Member | Required | Contract |
| --- | --- | --- |
| `name` | Yes | Stable channel identifier (e.g. `'lark'`, `'echo'`), recorded on `projects` and `channel_bindings` |
| `start(ctx)` | Yes | Connect/start receiving input using `ctx.ingest(...)` and report status via `ctx.status(...)` if applicable |
| `stop()` | Yes | Close transport/resources cleanly when `runtime.dispose()` shuts down |
| `deliver(message)` | Yes | Deliver an outbound `ChannelOutboundMessage` (`reply`, `topic_start`, `forward`, `file`, `announce`) and return `{ delivered, rootId?, threadId?, externalMessageId? }` |
| `fetchAttachment?(attachment)` | No | Lazily download inbound image/file bytes when needed by a run |
| `listChats?()` | No | Optional host chat listing hook exposed via `runtime.channels.chats(...)` |

### Messages and runtime

`ChannelAdapterContext` provides `{ ingest }` at minimum, and daemon/runtime hosts wire full durable ingress into `inbox_events` (`channel_bindings`), outbox delivery (`outbox`), and timers (`timers`) in `vela.db`. Outbound replies, topic starts, and routine announcements are persisted in SQLite `outbox` and retried safely until `deliver(...)` acknowledges delivery.

### Shared topic capabilities

In Runtime sessions, platform-agnostic control tools (`session_start`, `session_forward`, `session_list`, `session_read`, `session_message`, `timers`, `wait_for_input`, `send_file`, `skip_reply`) are wired by `driver/runtime-tools.ts` according to session kind (`group` vs `topic` vs `direct`) and active tool selection. `lark_search_history` remains Lark-specific.

### Topic commands

In an owned Lark group or topic, send `!stop`, `!restart`, `!status`, or `!timers` as the whole message to bypass model turns and inspect or control the run. `!stop` interrupts the active run cleanly while keeping history; `!restart` stops the active run, clears `leaf_message_id`, and drops all currently pending and processing inbox items in place without confirmation (recording the replaced tip for read-only history); `!status` prints model/token/cost status; `!timers` lists active timers in the local timezone without invoking the model.

### Restart recovery

Runtime stores projects, sessions, bindings, timers, background jobs, inbox events, and outbox rows in a single transactional SQLite WAL database (`$VELA_DIR/vela.db`). On startup, `await runtime.ready()` initializes runtime extensions and `await runtime.recover()` runs crash recovery across interrupted runs, due timers (`TimerScheduler` catches up at most once across downtime for routines), undelivered outbox entries, and orphaned background jobs.

### Run feedback lifecycle

Progress updates stream from `runtime.events.subscribe(...)` and `runtime.events.subscribeDeltas(...)` (`run_started`, `run_ended`, tool/compaction deltas, `queue_updated`, and `audit`). Channel adapters such as `LarkChannelAdapter` drive typing/progress cards and final reactions (`OnIt` / `DONE` / `CrossMark`) from these runtime events and outbox completion hooks.

## Gateway lifecycle

On receiving a channel message via `ctx.ingest(...)`, Runtime:

1. Resolves or admits the `ChannelBinding` and target session (`group`, `topic`, or `direct`) in `vela.db`.
2. Serializes or steers work per session queue; active topic/DM messages enqueue cleanly and record durable provenance (`inbox_events`).
3. Runs `VelaAgentDriver` against the session's `ExecutionEnv`, appending `vela_messages` / `usage_records` and outbox deliveries transactionally.
4. Delivers replies, topic starts, files, and announcements asynchronously via the adapter's idempotent `deliver(...)` and emits `channel` / `run_*` events.

`runtime.dispose()` stops registered channels, aborts active runs, drains pending persistence, and closes `vela.db`.

## Custom transports

Custom `LarkTransport` implementations must provide `getBotId`, `getSenderName`, `listMessages`, `listTopicMessages`, `reply`, `startTopic` and `forward`. `listTopicMessages(threadId, pageToken?)` returns `{ items, pageToken? }` in ascending creation order, with a next token only when more pages remain; use a thread container, page size 50 and no time filters. `listMessages` returns newest-first history with millisecond `create_time`; `reply` returns `{ messageId, createTime }` from the service's successful reply receipt. Sends/replies and API errors must reject, so the gateway reports failure instead of a successful reply.

`LarkMessageEvent.sender.sender_type` is required in the public transport contract. Classify human events as `user` and bot events as `bot`; only `user` events are admitted. Missing or unknown sender types are still rejected at runtime, including from untyped integrations.

`startTopic(messageId, title)` posts the title as the first visible message and returns `{ messageId, createTime, rootId, threadId }` from the successful threaded reply. `forward(messageId, threadId)` returns `{ messageId, createTime }` from the successful forward. Missing required receipt fields and platform errors must reject; do not pretend an unthreaded send created a topic.

A channel can include `files` on an incoming message. Each entry carries `{ name, hostPath }` for a completed private download and has a matching `[file: <name>]` marker in that message’s text. After selecting a local session, the gateway inserts the host path into that marker. Normal delivery and steering use the same rule. Non-local delivery fails before exposing any host path.

An injected Lark transport can implement `sendFile(chatId, { kind, name, bytes }, { replyToId?, replyInThread?, uuid? })`, returning a sent message receipt. The built-in transport uploads to the Feishu IM image or file endpoint, then posts the returned resource key. An owned topic uses an explicit in-thread reply to its root. A failed or uncertain post never redirects to the group.

For attachments, implement `getResource(messageId, key, type)` returning a Node readable stream, where `type` is `image` or `file`. The default transport calls `im.messageResource.get` and uses `getReadableStream()`.

For run controls and approval cards, implement `sendCard(chatId, card, replyToId?, uuid?, replyInThread?)` returning the service message ID, `patchCard(messageId, card)`, `addReaction(messageId, emoji)` returning the reaction ID, and `removeReaction(messageId, reactionId)` and accept the second handler in `start(onMessage, onAction)`. Send the Card 2.0 payload unchanged; do not flatten it into v1 `elements` / `action` / button `value` fields. Deliver the v2 callback body unchanged to `onAction` and return its `{ toast }` response to Lark. Group cards use `replyToId`; DM cards use `chatId`. Forward the supplied UUID on interactive create and reply. Card callbacks carry the original `context.open_message_id`, `context.open_chat_id` and authenticated operator open ID. The adapter context exposes `listApprovals(sessionId)`, `getApproval(sessionId, approvalId)` (including resolved choices) and `resolveApproval(sessionId, input)` on enabled channel sessions.
