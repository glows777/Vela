import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import {
  projectHostProjectMessage,
  wrapProjectMessageEmitter,
} from '../../src/main/projects/v3-harness-extensions.ts'
import { matchInlineCodeArtifact } from '../../src/renderer/artifacts/artifact-discovery.ts'
import { discoverProjectMessageArtifacts } from '../../src/renderer/artifacts/project-message-artifacts.ts'
import { projectMessageDisplaySegments } from '../../src/renderer/projects/project-message-helpers.ts'
import { projectMarkdownDisplaySegments } from '../../src/shared/display-projection/projector.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import type { ProjectMessage } from '../../src/shared/projects.ts'
import { ProjectMessageSchema } from '../../src/shared/protocol/projects-wire-schemas.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'proj-disp-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# display projection\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

async function callMcp(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return {
    status: res.status,
    json: (await res.json()) as {
      result?: {
        content?: Array<{ type: string; text: string }>
        isError?: boolean
      }
      error?: { code: number; message: string }
    },
  }
}

function createMinimalHerdrHost(home: string) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/proj-disp-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    client: {
      getSnapshot: buildSnapshot,
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        const address = `t${seq++}`
        const term: HerdrTerminal = {
          address,
          machine: input.on ?? null,
          engine: input.argv?.[0] ?? 'claude',
          name: input.name ?? null,
          title: input.name ?? '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 9100 + seq,
          parent: null,
          cols: 120,
          rows: 40,
          keep: input.keep === true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'idle' },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: '',
        }
        terminals.set(address, term)
        emitSnapshot()
        return term
      },
      async get(address: string) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        return found
      },
      async label(address: string, labels: Record<string, string>) {
        const cur = terminals.get(address)
        if (!cur) throw new Error(`Terminal not found: ${address}`)
        const updated = { ...cur, labels: { ...cur.labels, ...labels } }
        terminals.set(address, updated)
        emitSnapshot()
        return updated
      },
      async send(terminal: string) {
        const cur = terminals.get(terminal)
        return { turn: (cur?.turn ?? 0) + 1, started: true, status: 'working' }
      },
      async kill(address: string) {
        const cur = terminals.get(address)
        if (!cur) throw new Error(`Terminal not found: ${address}`)
        const next = { ...cur, state: 'finished', exit_code: 0 }
        terminals.set(address, next)
        emitSnapshot()
        return next
      },
      async rm(address: string) {
        terminals.delete(address)
        emitSnapshot()
      },
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }

  return {
    host,
    dispose() {
      worktreeService.dispose()
      snapshotListeners.clear()
    },
  }
}

const SAMPLE_HTML_DOC = [
  '<!doctype html>',
  '<html><head><title>Launch Metrics</title></head>',
  '<body><main><h1>Launch Metrics</h1><p>Ready for review.</p></main></body>',
  '</html>',
].join('\n')

const SAMPLE_MERMAID = [
  '%% title: Delivery Flow',
  'flowchart LR',
  '  Thread --> Library',
  '  Library --> Panel',
].join('\n')

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Host ProjectMessage.displaySegments projection (read/emit without JSONL persistence)', () => {
  test('listMessages and live project_message_appended populate displaySegments for agent messages only and never write them to messages.jsonl', async () => {
    const agentDir = makeTempDir('vela-proj-disp-agent-')
    const home = makeTempDir('vela-proj-disp-home-')
    const repo = initGitRepo('proj-disp')
    const herdr = createMinimalHerdrHost(home)
    cleanupCallbacks.push(() => herdr.dispose())

    const runtime = new ProjectRuntime({
      herdr: herdr.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtime.dispose())

    const liveMessages: ProjectMessage[] = []
    runtime.subscribe((ev: ProjectRuntimeEvent) => {
      if (ev.type === 'project_message_appended') {
        liveMessages.push(ev.message)
      }
    })
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Apollo',
      slug: 'apollo',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)
    const mainToken = readProjectSessionToken({
      env: main.env,
      argv: main.argv,
      agentDir,
      sessionBundle: main.sessionBundle,
    })!
    const worker = await runtime.spawnThread(proj.slug, {
      title: 'UI Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await herdr.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
    const workerToken = readProjectSessionToken({
      env: worker.env,
      argv: worker.argv,
      agentDir,
      sessionBundle: worker.sessionBundle,
    })!

    const mcpUrl = runtime.getMcpServerUrl()!

    // 1. Human message -> displaySegments MUST be omitted in live event and listMessages
    await runtime.sendChannelMessage(
      proj.slug,
      'Please summarize the rollout with interactive controls.',
    )

    // 2. Coordinator posts Intelligent UI MDX over MCP -> live event carries displaySegments
    const mdxContent = [
      '### Rollout Estimator',
      '',
      '<vela-js>',
      'const state = { pct: 50 }',
      '</vela-js>',
      '',
      'Current rollout: {state.pct}%',
      '',
      '<Slider value={state.pct} min={0} max={100} />',
    ].join('\n')
    const coordRes = await callMcp(mcpUrl, mainToken, 'tools/call', {
      name: 'post_message',
      arguments: {
        target: 'channel',
        content: mdxContent,
        last_message: true,
      },
    })
    expect(coordRes.status).toBe(200)
    expect(coordRes.json.result?.isError).toBe(false)

    // 3. System message appended directly to channelStore -> MUST omit displaySegments on read & emit
    const sysMsg = await runtime.channelStore.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'system' },
      content: 'System maintenance checkpoint completed.',
    })
    expect(projectHostProjectMessage(sysMsg).displaySegments).toBeUndefined()

    const wrappedEmitted: ProjectMessage[] = []
    const wrappedEmit = wrapProjectMessageEmitter((ev) => {
      if (ev.type === 'project_message_appended') {
        wrappedEmitted.push(ev.message)
      }
    })
    wrappedEmit({
      type: 'project_message_appended',
      projectSlug: proj.slug,
      target: 'channel',
      message: sysMsg,
    })
    expect(wrappedEmitted[0]?.displaySegments).toBeUndefined()

    // 4. Thread posts fenced HTML + Mermaid over MCP -> live event carries displaySegments
    const threadContent = [
      'Built the interactive preview and architecture diagram:',
      '',
      '```html',
      SAMPLE_HTML_DOC,
      '```',
      '',
      '```mermaid',
      SAMPLE_MERMAID,
      '```',
    ].join('\n')
    const threadRes = await callMcp(mcpUrl, workerToken, 'tools/call', {
      name: 'post_message',
      arguments: {
        content: threadContent,
        last_message: true,
      },
    })
    expect(threadRes.status).toBe(200)
    expect(threadRes.json.result?.isError).toBe(false)

    // Check live emitted events
    const liveHuman = liveMessages.find((m) => m.author.kind === 'human')!
    const liveCoord = liveMessages.find((m) => m.author.kind === 'coordinator')!
    const liveThread = liveMessages.find((m) => m.author.kind === 'thread')!

    expect(liveHuman.displaySegments).toBeUndefined()
    expect(liveCoord.displaySegments).toEqual(
      projectMarkdownDisplaySegments(liveCoord.content, {
        baseId: `proj-msg:${liveCoord.id}`,
        streaming: false,
      }).displaySegments,
    )
    expect(liveCoord.displaySegments?.some((seg) => seg.kind === 'mdx')).toBe(
      true,
    )
    expect(liveThread.displaySegments).toEqual(
      projectMarkdownDisplaySegments(liveThread.content, {
        baseId: `proj-msg:${liveThread.id}`,
        streaming: false,
      }).displaySegments,
    )
    expect(
      liveThread.displaySegments?.filter((seg) => seg.kind === 'artifact_card')
        .length,
    ).toBe(2)

    // Check listMessages (channel + thread)
    const channelPage = await runtime.listMessages(proj.slug, 'channel')
    expect(channelPage.messages).toHaveLength(3)
    const [listedHuman, listedCoord, listedSystem] = channelPage.messages
    expect(listedHuman!.displaySegments).toBeUndefined()
    expect(listedCoord!.displaySegments).toEqual(liveCoord.displaySegments)
    expect(listedSystem!.displaySegments).toBeUndefined()

    // Renderer helper reuses host-projected displaySegments directly when present
    expect(projectMessageDisplaySegments(listedCoord!)).toBe(
      listedCoord!.displaySegments!,
    )

    const threadPage = await runtime.listMessages(proj.slug, worker.thread.id)
    const listedThread = threadPage.messages.find(
      (m) => m.author.kind === 'thread',
    )!
    expect(listedThread.displaySegments).toEqual(liveThread.displaySegments)

    // Validate Zod wire schema accepts both projected and unprojected messages
    for (const msg of [...channelPage.messages, ...threadPage.messages]) {
      expect(() => ProjectMessageSchema.parse(msg)).not.toThrow()
    }

    // Verify JSONL files on disk NEVER persist displaySegments
    const layout = runtime.store.layoutFor(proj.slug)
    const channelJsonl = readFileSync(layout.channelMessagesFile, 'utf8')
    expect(channelJsonl).not.toContain('displaySegments')
    for (const line of channelJsonl.trim().split('\n')) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      expect('displaySegments' in parsed).toBe(false)
    }
    const threadJsonl = readFileSync(
      join(layout.threadsMessagesDir, worker.thread.id, 'messages.jsonl'),
      'utf8',
    )
    expect(threadJsonl).not.toContain('displaySegments')
  })

  test('projectMessageDisplaySegments re-projects > 16 KiB fenced HTML locally untruncated so matchInlineCodeArtifact matches discoverProjectMessageArtifacts', () => {
    const padding = Array.from(
      { length: 420 },
      (_, i) => `  <p data-row="${i}">Row ${i}: ${'x'.repeat(36)}</p>`,
    ).join('\n')
    const largeHtml = [
      '<!doctype html>',
      '<html><head><title>Large Interactive Dashboard</title></head>',
      '<body>',
      '<main>',
      padding,
      '</main>',
      '</body></html>',
    ].join('\n')
    expect(Buffer.byteLength(largeHtml, 'utf8')).toBeGreaterThan(20 * 1024)

    const rawMsg: ProjectMessage = {
      id: 'msg_large_html',
      projectSlug: 'apollo',
      target: 'channel',
      author: { kind: 'coordinator' },
      content: `Built the full report:\n\n\`\`\`html\n${largeHtml}\n\`\`\``,
      timestamp: 1_760_000_005_000,
    }

    // Host wire projection caps inlineSource at 16 KiB for iOS/Mobile Bridge
    const hostProjected = projectHostProjectMessage(rawMsg)
    const wireCard = hostProjected.displaySegments?.find(
      (seg) => seg.kind === 'artifact_card',
    )
    expect(wireCard?.kind).toBe('artifact_card')
    if (wireCard?.kind === 'artifact_card') {
      expect(wireCard.card.inlineSourceTruncated).toBe(true)
      expect(wireCard.card.inlineSource!.length).toBeLessThan(largeHtml.length)
    }

    // Desktop helper detects truncation and re-projects full untruncated inlineSource
    const desktopSegments = projectMessageDisplaySegments(hostProjected)
    expect(desktopSegments).not.toBe(hostProjected.displaySegments)
    const desktopCard = desktopSegments.find(
      (seg) => seg.kind === 'artifact_card',
    )
    expect(desktopCard?.kind).toBe('artifact_card')
    if (desktopCard?.kind !== 'artifact_card') return
    expect(desktopCard.card.inlineSourceTruncated).toBeUndefined()
    expect(desktopCard.card.inlineSource).toBe(largeHtml)

    // Matches discoverProjectMessageArtifacts via matchInlineCodeArtifact
    const discovered = discoverProjectMessageArtifacts([hostProjected], {
      projectKey: 'apollo',
    })
    const matched = matchInlineCodeArtifact(discovered, {
      messageId: hostProjected.id,
      language: desktopCard.card.language ?? 'html',
      source: desktopCard.card.inlineSource ?? '',
    })
    expect(matched).toBeDefined()
    expect(matched?.title).toBe('Large Interactive Dashboard')
    expect(matched?.source.kind).toBe('inline')
  })
})
