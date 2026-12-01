# Core: using and verifying the SDK

For agents that build on Vela or change its core (agent loop, sessions, context, extensions API). The first half gets you running; the second half lists the core behaviors, how to see each one through the public SDK, and which e2e test already covers it. Every recipe below was run on 2026-10-15, except the session cwd row (2026-10-19).

## Getting started

Pick the surface first:

| You are | Use | Docs |
|---|---|---|
| TypeScript in the same process or local daemon IPC | `createRuntime()` or `connectRuntime()` from `@glows777/vela` (see [packages](../../docs/sdk.md#packages)) | [sdk](../../docs/sdk.md) |
| Another language or process | `vela --mode json "<prompt>"` (one run) or `connectRuntime()` over `vela.sock` | [json](../../docs/json.md) |
| Adding tools, commands, providers, hooks or a chat app | An extension: `(vela) => { vela.registerTool(…); vela.on(…) }` | [extensions](../../docs/extensions.md), [channels](../../docs/channels.md) |
| Testing any of the above offline | `@glows777/vela/testing` | [testing](../../docs/testing.md) |

[docs/index.md](../../docs/index.md) maps every other question to its page; the runnable examples are in [examples/](../../examples/) (`examples/sdk/01-minimal.ts` first).

The smallest real program, offline (swap the faux model for `'openai/<id>'` plus `providers: loadConfig().providers` to use a real one):

```ts
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText, fauxToolCall } from '@glows777/vela/testing'

const model = createFauxModel({ responses: [fauxToolCall('bash', { command: 'ls' }), fauxText('done')] })
const runtime = createRuntime({ ephemeral: true, defaultModel: model, mcp: false })
try {
  await runtime.ready()
  const session = await runtime.sessions.create({ name: 'demo' })
  runtime.events.subscribe((e) => console.log(e.type)) // run_started … tool_finished … run_finished
  await runtime.prompt(session.id, { text: 'what is here?' })
  await runtime.waitForIdle(session.id)
  console.log((await runtime.sessions.messages({ sessionId: session.id })).messages.at(-1))
} finally {
  await runtime.dispose()
}
```

For concise single-session tests, `createTestVela()` (`@glows777/vela/testing` / `test/support/vela.ts`) wraps `createRuntime()` in a temp cwd with seeded files and helpers (`runtime`, `sessionId`, `run`, `eventsOf`, `eventTypes`, `lastAssistantText`, `messages`, `model.calls`, `exists`, `readFile`):

```ts
const t = createTestVela({ files: { 'a.txt': 'A' }, responses: [fauxToolCall('read', { path: 'a.txt' }), (req) => fauxText(`saw ${req.toolResults[0].output}`)] })
await t.run('read it')
t.lastAssistantText()      // the model saw the tool result
await cleanupTestVelas()
```

A faux response can be a function of the request (`req.lastUserText`, `req.toolResults`, `req.tools`): that is how a check sees what the model was actually sent.

## Verifying core

Write a script in the run's `work/` that imports `$REPO/packages/vela/src/index.ts` and `$REPO/packages/vela/src/testing/index.ts`, and run it with `$H exec $RUN core env REPO=$REPO bun core-check.ts` (see [SKILL.md](SKILL.md)). Drive the behavior your change touches plus its neighbors, then read the matching e2e test to see what is already pinned down. `t` is a `createTestVela(…)`; `call(…)` is `fauxToolCall(…)`.

| Behavior | Recipe | Check | Covered in |
|---|---|---|---|
| One turn | `responses: [fauxText('hi')]`, `t.run('x')` | Events start `run_started`, end `run_finished`; 2 messages persisted in SQLite `vela.db` | e2e/basic |
| Parallel tools | `[[call('read',{path:'a.txt'}), call('read',{path:'b.txt'})], fauxText('ok')]` | `t.model.calls[1].toolResults.length === 2` | e2e/tools |
| Retry | `[fauxError('429 Too Many Requests'), fauxText('ok')]` | One `auto_retry_start`, answer `ok` | e2e/resilience |
| No retry on 4xx | `[fauxError('400 Bad Request: …')]` | `run` rejects with the 400; no `auto_retry_start` | e2e/resilience |
| Broken stream | `[fauxStreamError('ECONNRESET', 'half'), fauxText('whole')]` | Only `whole` is in history | e2e/resilience |
| Abort | `[fauxHang(), fauxText('again')]`; `runtime.stop(sid)` after 50 ms | `run_finished` status `stopped`; the next `run` works | e2e/resilience |
| Concurrent prompt | Second `prompt()` on a busy session | Both queue safely in `inbox_events`; use `steer` when interrupting an active turn | e2e/resilience, e2e/queue |
| Steer | `faux: { chunkDelayMs: 20 }`, tool call then `(req) => fauxText(req.lastUserText)`; `steer(sid, 'S')` during the run | The next request ends with `S` | e2e/queue |
| Truncated tool call | `call('read', {…}, { finishReason: 'length' })` | Error `tool_finished`; the loop continues | e2e/resilience |
| Long tool output | `call('bash', { command: 'seq 1 20000' })` | The model gets a preview and a `tool-results/<id>.txt` path | e2e/tools |
| Manual compact | 4 turns, `generate: [fauxSummary()]`, `runtime.sessions.compact(sid)` | Message 0 holds `[Summary of the earlier conversation]`; `compaction_finished` reason `manual` | e2e/context |
| Threshold compact | `limits: { summaryThreshold: 50000 }`, four `fauxText` replies with `usage: { input: 60000 }` on the fourth, then one more `fauxText`, `generate: [fauxSummary()]`, five short prompts | No `compaction_finished` before the last prompt. That prompt emits reason `threshold`. Six ~800-character turns at a threshold of 6000 emit none, because faux reports prompt tokens and that count stays under 6000 | e2e/context |
| Overflow | 4 turns, then `fauxError('prompt is too long: 250000 tokens > 200000 maximum')`, `fauxText('after')` | `compaction_finished` reason `overflow`, answer `after` | e2e/context |
| Tool selection, block hooks, and approval suspension | `defaultTools: ['-write']`; load `examples/extensions/confirm-dangerous.ts` and issue `rm junk.txt`; separately load an extension returning `{ approval: { summary } }` from `tool_call` (or `toolApprovalCheck`) and resolve via `runtime.approvals.resolve` | Unselected tool is not active; `confirm-dangerous.ts` blocks dangerous calls and preserves the file; an `{ approval }` hook suspends the run in `waiting_human`, approval executes the tool, and denial returns the refusal reason without executing | e2e/extensions, e2e/confirm-dangerous |
| Hooks | `extensions: [(v) => { v.on('tool_call', e => ({ block: true, reason })); v.on('tool_result', () => ({ output: 'X' })) }]` | `[Blocked by hook] …`; the model sees `X`; mutating `e.input` changes the call | e2e/extensions |
| Providers, model, thinking | `v.registerProvider('local', { models: [{ id: 'm1', reasoning: true }], createModel })`; `await runtime.ready()`; `sessions.setModel(sid, 'local/m1')`, `sessions.setThinkingLevel(sid, 'high')` | Answer from that model; `sessions.inspect(sid).thinkingLevel` | e2e/models |
| Session tree | 2 turns; `sessions.fork(sid, ...)`, `sessions.navigateTree(sid, ...)`, `sessions.clone(sid, ...)` | Fork returns `sessionId` and the history before it; navigate returns `selectedText`; clone copies the branch | e2e/session-tree |
| Persistence | `createRuntime({ agentDir: '.d', defaultModel: model })`, prompt, `dispose()`; a new `createRuntime({ agentDir: '.d', defaultModel: model })`, continue session | Resumed history in `<agentDir>/vela.db`; `sessions.listSummaries()`; with `ephemeral: true`, runs use `:memory:` SQLite | e2e/session, e2e/sessions, e2e/sdk |
| Image inputs | Load a fixture as `{ type: 'image', data: base64, mimeType }`; `runtime.prompt(sid, { text, attachments })`, then `steer`, `clone`, `fork`; switch between text-only and vision model metadata | Provider receives an image file; oversized images become <=2000px / <=4.5 MiB; text-only request has a placeholder but history still has image data; invalid images have a text reason; summaries contain no base64 text | e2e/images |
| Tool image results | Run `examples/sdk/06-tool-images.ts`; call read on a misleading image extension; replace tool content in a hook; change to a text-only model, dispose and resume | Canonical inline image, post-hook resize, text-only omission, resumed vision image; no base64 in caption files or summary text | e2e/tool-images, e2e/tool-image-file-limits, e2e/tool-image-providers |
| Session cwd | `proj-b/AGENTS.md` exists; `runtime.sessions.create({ location: { environment: 'local', cwd: 'proj-b' } })`; faux `write` `out.txt`, then `(req) => fauxText(req.system.includes('<B rule>') ? 'yes' : 'no')` | `proj-b/out.txt` exists and the Vela cwd has no `out.txt`; the system prompt carries proj-b's AGENTS.md | e2e/session-cwd |
| Many sessions | `Promise.all([runtime.prompt(a, ...), runtime.prompt(b, ...)])` | Separate histories | e2e/sessions |
| User bash, dispose | `runtime.sessions.execBash(sid, 'echo X')`, then `prompt` | `exitCode` 0; `runtime` operations fail after `dispose()` | e2e/user-bash, e2e/disposal |

Beyond this table: channels and guests are in [journeys.md](journeys.md#sdk-sdk-channels); memory and MCP in their e2e files.

When a recipe shows a bug, the fix starts with a faux scenario in the matching e2e file (see [test/README.md](../../test/README.md)).
