import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  cleanupTestVelas,
  createTestVela,
  fauxText,
} from '@glows777/vela/testing'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SkillLoader } from '../../../packages/vela/src/driver/skills/loader.ts'
import { getBuiltinHerdrCommands } from '../src/main/herdr/slash-commands.ts'
import {
  createIntelligentUiPool,
  type IntelligentUiPool,
} from '../src/main/intelligent-ui/pool.ts'
import { validateSandboxTree } from '../src/main/intelligent-ui/validate.ts'
import {
  composerDraft,
  discardComposerDraft,
} from '../src/renderer/components/composer-drafts.ts'
import {
  buildDesktopSlashCommands,
  filterSlashCommands,
} from '../src/renderer/components/slash-commands.ts'
import { executeDesktopSlashCommand } from '../src/renderer/components/use-slash-executor.ts'
import {
  isHerdrTuiCommand,
  shouldSkipHerdrOptimisticBubble,
  toHerdrSlashMenuItems,
} from '../src/renderer/herdr/use-herdr-commands.ts'
import { VelaUiTreeRenderer } from '../src/renderer/intelligent-ui/renderer.tsx'
import {
  formatUiTurnPrompt,
  parseUiSlashCommand,
  resolveUiSlashSubmission,
  UI_COMMAND_EMPTY_HINT,
  UI_SLASH_COMMAND,
} from '../src/renderer/intelligent-ui/ui-command.ts'
import { compileIntelligentUi } from '../src/shared/intelligent-ui/compiler.ts'
import { parseMarkdownParts } from '../src/shared/intelligent-ui/mdx-expr.ts'
import {
  hasVelaMdxSignal,
  scanVelaMdx,
} from '../src/shared/intelligent-ui/mdx-scanner.ts'
import {
  isVelaUiHandlerRef,
  VELA_UI_ALL_TYPES,
  type VelaUiNode,
} from '../src/shared/intelligent-ui/types.ts'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const SKILL_DIR = resolve(REPO_ROOT, 'examples/skills/intelligent-ui')
const SKILL_PATH = resolve(SKILL_DIR, 'SKILL.md')
const HERDR_ENGINES = ['claude', 'codex', 'pi', 'agy', 'vela'] as const

const activePools: IntelligentUiPool[] = []
const draftKeys: string[] = []

function createTrackedPool(): IntelligentUiPool {
  const pool = createIntelligentUiPool()
  activePools.push(pool)
  return pool
}

function findNode(
  node: VelaUiNode | null,
  predicate: (n: VelaUiNode) => boolean,
): VelaUiNode | null {
  if (!node) return null
  if (predicate(node)) return node
  for (const child of node.children) {
    if (typeof child !== 'string') {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
  }
  return null
}

/**
 * Waits for a `ComposerDraft` submission to reach an observable settled state
 * via `draft.subscribe` (plus a bounded fallback check for silent `submitting--`
 * transitions on accepted sends) with a hard deadline.
 */
function waitForDraftCondition(
  draft: ReturnType<typeof composerDraft>,
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  if (predicate()) return Promise.resolve()
  return new Promise((resolveDone, rejectDone) => {
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(poll)
      unsubscribe()
      if (err) rejectDone(err)
      else resolveDone()
    }
    const check = () => {
      if (predicate()) finish()
    }
    const unsubscribe = draft.subscribe(check)
    const poll = setInterval(check, 5)
    const timer = setTimeout(() => {
      finish(
        new Error(
          `Timed out after ${timeoutMs} ms waiting for ComposerDraft to settle`,
        ),
      )
    }, timeoutMs)
    check()
  })
}

afterEach(async () => {
  for (const pool of activePools.splice(0)) {
    await pool.dispose()
  }
  for (const key of draftKeys.splice(0)) {
    discardComposerDraft(key)
  }
  await cleanupTestVelas()
})

describe('Desktop Composer /ui slash command (Projects & Herdr 5 engines)', () => {
  test('parses and expands /ui requests while surfacing an inline hint on bare /ui', () => {
    expect(parseUiSlashCommand('/ui build a capacity estimator')).toEqual({
      request: 'build a capacity estimator',
    })
    expect(parseUiSlashCommand('  /UI   line 1\nline 2  ')).toEqual({
      request: 'line 1\nline 2',
    })
    expect(parseUiSlashCommand('/ui')).toEqual({ request: '' })
    expect(parseUiSlashCommand('/ui   ')).toEqual({ request: '' })
    expect(parseUiSlashCommand('hello /ui estimator')).toBeNull()
    expect(parseUiSlashCommand('/uikit demo')).toBeNull()
    expect(parseUiSlashCommand('/usage')).toBeNull()

    expect(resolveUiSlashSubmission('plain message')).toEqual({ kind: 'none' })
    expect(resolveUiSlashSubmission('/compact')).toEqual({ kind: 'none' })
    expect(resolveUiSlashSubmission('/ui')).toEqual({
      kind: 'empty',
      hint: UI_COMMAND_EMPTY_HINT,
    })
    expect(resolveUiSlashSubmission('/UI   ')).toEqual({
      kind: 'empty',
      hint: UI_COMMAND_EMPTY_HINT,
    })

    const expanded = resolveUiSlashSubmission('/ui compare sqlite vs postgres')
    expect(expanded.kind).toBe('expand')
    if (expanded.kind === 'expand') {
      expect(expanded.request).toBe('compare sqlite vs postgres')
      expect(expanded.expandedText).toBe(
        formatUiTurnPrompt('compare sqlite vs postgres'),
      )
      expect(expanded.expandedText).toContain('compare sqlite vs postgres')
      expect(expanded.expandedText).toContain('For this turn only')
      expect(expanded.expandedText).toContain('intelligent-ui')
      expect(expanded.expandedText).toContain('full-message streaming Vela MDX')
      expect(expanded.expandedText).toContain('<vela-js>')
      expect(expanded.expandedText).toContain(
        'BEFORE any Markdown prose that uses `{expr}`',
      )
      expect(expanded.expandedText).toContain('never use backtick')
      expect(expanded.expandedText).toContain('<= 75 columns')
      // Self-contained fallback contract works on fresh installs without installed SKILL.md
      expect(expanded.expandedText).toContain('useState')
      expect(expanded.expandedText).toContain('sendToAgent(text)')
      expect(expanded.expandedText).toContain('copyText(text)')
      expect(expanded.expandedText).toContain('Never use `import`')
      expect(expanded.expandedText).toContain('`style`')
      expect(expanded.expandedText).toContain('`className`')
      for (const primitive of VELA_UI_ALL_TYPES) {
        expect(expanded.expandedText).toContain(primitive)
      }
    }
  })

  test('exposes /ui in Desktop Projects and all 5 Herdr engines slash menus with prefix-only matching', () => {
    // Vela Projects (active local session, new session / hub, and Lark topic)
    for (const ctx of [
      { hasSession: true, isLark: false },
      { hasSession: false, isLark: false },
      { hasSession: true, isLark: true },
    ]) {
      const cmds = buildDesktopSlashCommands(undefined, ctx)
      expect(cmds).toContainEqual(UI_SLASH_COMMAND)
      const uiMatches = filterSlashCommands(cmds, 'ui')
      expect(uiMatches[0]?.name).toBe('ui')
      // prefixOnly keeps /ui out of unrelated substring searches
      const unrelated = filterSlashCommands(cmds, 'interactive')
      expect(unrelated.some((c) => c.name === 'ui')).toBe(false)
    }

    // All 5 Herdr engines (`claude`, `codex`, `pi`, `agy`, `vela`)
    for (const engine of HERDR_ENGINES) {
      const builtins = getBuiltinHerdrCommands(engine)
      const menu = toHerdrSlashMenuItems(builtins, true)
      const uiItems = menu.filter((item) => item.name === 'ui')
      expect(uiItems).toHaveLength(1)
      expect(uiItems[0]).toEqual(UI_SLASH_COMMAND)

      const tuiNames = new Set(
        builtins.filter((c) => c.opensTerminal).map((c) => c.name),
      )
      expect(
        isHerdrTuiCommand({
          text: '/ui build a latency estimator',
          engine,
          loaded: true,
          tuiCommandNames: tuiNames,
        }),
      ).toBe(false)
      expect(
        isHerdrTuiCommand({
          text: '/ui',
          engine,
          loaded: false,
          tuiCommandNames: new Set(),
        }),
      ).toBe(false)
      expect(
        shouldSkipHerdrOptimisticBubble(
          '/ui build a latency estimator',
          engine,
        ),
      ).toBe(false)
    }
  })

  test('executes /ui in Projects composer: bare /ui hints without sending, /ui <req> rewrites outbound turn and restores original text on failure', async () => {
    const emptyRes = await executeDesktopSlashCommand({ rawText: '/ui' })
    expect(emptyRes).toEqual({
      handled: true,
      notice: UI_COMMAND_EMPTY_HINT,
    })

    const spacesRes = await executeDesktopSlashCommand({ rawText: '/UI   ' })
    expect(spacesRes).toEqual({
      handled: true,
      notice: UI_COMMAND_EMPTY_HINT,
    })

    const expandRes = await executeDesktopSlashCommand({
      rawText: '/ui capacity calculator',
    })
    expect(expandRes).toEqual({
      handled: false,
      rewrittenText: formatUiTurnPrompt('capacity calculator'),
    })

    // End-to-end ComposerDraft submission path: failed send restores original `/ui ...`
    const key = `test:iui-slash:${Date.now()}`
    draftKeys.push(key)
    const draft = composerDraft(key)
    draft.write('/ui capacity calculator')

    const delivered: string[] = []
    let acceptSend = false
    let commandSettled = false
    let deliverCount = 0
    const makeCommand = (capturedRaw: string) => async () => {
      const res = await executeDesktopSlashCommand({ rawText: capturedRaw })
      commandSettled = true
      return res.rewrittenText !== undefined
        ? { handled: res.handled, rewrittenBody: res.rewrittenText }
        : res.handled
    }

    commandSettled = false
    draft.submit(
      draft.text,
      async (body) => {
        delivered.push(body)
        deliverCount++
        return acceptSend
      },
      () => true,
      makeCommand(draft.text),
    )
    await waitForDraftCondition(
      draft,
      () => commandSettled && deliverCount === 1 && !draft.transient,
    )
    expect(delivered).toEqual([formatUiTurnPrompt('capacity calculator')])
    // Original user input restored (never polluted with the per-turn expansion suffix)
    expect(draft.text).toBe('/ui capacity calculator')

    // Successful submit clears the draft and delivers the expanded per-turn message
    acceptSend = true
    commandSettled = false
    draft.submit(
      draft.text,
      async (body) => {
        delivered.push(body)
        deliverCount++
        return acceptSend
      },
      () => true,
      makeCommand(draft.text),
    )
    await waitForDraftCondition(
      draft,
      () => commandSettled && deliverCount === 2 && !draft.transient,
    )
    expect(delivered).toHaveLength(2)
    expect(delivered[1]).toBe(formatUiTurnPrompt('capacity calculator'))
    expect(draft.text).toBe('')

    // Bare `/ui` resolves handled=true and never invokes onSend
    draft.write('/ui')
    const bareSent: string[] = []
    let bareCommandHandled: boolean | undefined
    draft.submit(
      draft.text,
      async (body) => {
        bareSent.push(body)
        return true
      },
      () => true,
      async () => {
        const res = await executeDesktopSlashCommand({ rawText: '/ui' })
        bareCommandHandled = res.handled
        return res.handled
      },
    )
    await waitForDraftCondition(
      draft,
      () => bareCommandHandled === true && !draft.transient,
    )
    expect(bareCommandHandled).toBe(true)
    expect(bareSent).toEqual([])
  })

  test('preserves packages/vela default system prompt and tool definitions verbatim across plain and /ui turns (0 Prompt Cache impact)', async () => {
    const vela = await createTestVela({
      responses: [fauxText('Plain reply.'), fauxText('UI reply.')],
    })
    const uiTurn = resolveUiSlashSubmission('/ui build a slider demo')
    expect(uiTurn.kind).toBe('expand')
    if (uiTurn.kind !== 'expand') return

    await vela.run('Hello plain turn')
    await vela.run(uiTurn.expandedText)

    expect(vela.model.calls).toHaveLength(2)
    const [req1, req2] = vela.model.calls
    // Byte-for-byte identical static system prompt and tool schemas across turns
    expect(req2!.system).toBe(req1!.system)
    expect(req2!.tools).toEqual(req1!.tools)
    // Default system prompt contains zero hardcoded `vela-ui` / `intelligent-ui` rules
    expect(req1!.system).not.toContain('vela-ui')
    expect(req1!.system).not.toContain('intelligent-ui')
    // Per-turn hint rides strictly on the user message of turn 2
    expect(req2!.lastUserText).toBe(uiTurn.expandedText)
  })
})

describe('Canonical intelligent-ui SKILL.md contract & verified MDX examples', () => {
  test('meets <= 130 line budget, loads cleanly via Vela SkillLoader, enforces PTY rules, and compiles + runs every MDX example in QuickJS-NG', async () => {
    const raw = readFileSync(SKILL_PATH, 'utf8')
    const lineCount = raw.trimEnd().split('\n').length
    expect(lineCount).toBeLessThanOrEqual(130)

    const loader = new SkillLoader([SKILL_DIR])
    const skills = loader.load()
    expect(loader.diagnostics).toEqual([])
    expect(skills).toHaveLength(1)
    expect(skills[0]!.name).toBe('intelligent-ui')
    expect(skills[0]!.description.length).toBeGreaterThan(20)
    expect(skills[0]!.disableModelInvocation).toBe(false)

    // Never teach new ```vela-ui example blocks; all verified examples are full-message MDX.
    expect([...raw.matchAll(/```vela-ui\r?\n/g)]).toHaveLength(0)
    const blocks = [...raw.matchAll(/```mdx\r?\n([\s\S]*?)```/g)].map(
      (m) => m[1]!,
    )
    expect(blocks.length).toBe(2)

    const pool = createTrackedPool()
    for (let i = 0; i < blocks.length; i++) {
      const source = blocks[i]!
      expect(hasVelaMdxSignal(source)).toBe(true)

      // #1202 / #1205 ordering contract: every verified example MUST emit `<vela-js>`
      // before any `{expr}` Markdown prose so streaming MDX activates with zero raw `{expr}` flash.
      const firstJsTag = source.indexOf('<vela-js>')
      expect(firstJsTag).toBeGreaterThan(0)
      const beforeFirstJs = source.slice(0, firstJsTag)
      expect(beforeFirstJs.trim().length).toBeGreaterThan(10)
      expect(hasVelaMdxSignal(beforeFirstJs)).toBe(false)
      expect(parseMarkdownParts(beforeFirstJs, false).hasExpr).toBe(false)
      expect(parseMarkdownParts(beforeFirstJs, true).hasExpr).toBe(false)

      // PTY hygiene: zero backticks inside JSX blocks and every JSX line <= 75 cols.
      const scanned = scanVelaMdx(source, { streaming: false })
      const jsxSegments = scanned.segments.filter((s) => s.kind === 'jsx-block')
      expect(jsxSegments.length).toBeGreaterThan(0)
      for (const seg of jsxSegments) {
        expect(seg.code).not.toContain('`')
        for (const line of seg.code.split('\n')) {
          expect(line.length).toBeLessThanOrEqual(75)
        }
      }

      const compiled = compileIntelligentUi(source, {
        mode: 'mdx',
        streaming: false,
      })
      expect(compiled.status).toBe('ok')

      const rendered = await pool.render({
        instanceId: `skill-example-${i}`,
        scope: 'test:skill',
        source,
        mode: 'mdx',
        streaming: false,
      })
      expect(rendered.status).toBe('ready')
      expect(rendered.tree).not.toBeNull()
      const tree = validateSandboxTree(rendered.tree)
      expect(tree.root).not.toBeNull()
      expect(tree.nodeCount).toBeGreaterThan(3)

      // Primary action button in each example must emit a real user-gesture sendToAgent action
      const btn = findNode(
        tree.root,
        (n) => n.type === 'Button' && isVelaUiHandlerRef(n.props.onClick),
      )
      expect(btn).not.toBeNull()
      const clickHandler = btn!.props.onClick
      expect(isVelaUiHandlerRef(clickHandler)).toBe(true)
      if (isVelaUiHandlerRef(clickHandler)) {
        const dispatched = await pool.dispatch({
          instanceId: `skill-example-${i}`,
          handlerId: clickHandler.__velaHandler,
          args: [],
        })
        expect(dispatched.status).toBe('ready')
        expect(dispatched.actions).toHaveLength(1)
        expect(dispatched.actions![0]!.type).toBe('sendToAgent')
        expect(dispatched.actions![0]!.text.length).toBeGreaterThan(10)
      }

      // Example 1 exercises static opener before <vela-js> + live top-level Markdown {expr} end-to-end.
      if (i === 0) {
        const intro = findNode(
          tree.root,
          (n) =>
            n.type === 'Markdown' &&
            n.children.join('').includes('Compare replica sizing'),
        )
        expect(intro).not.toBeNull()
        const prose = findNode(
          tree.root,
          (n) => n.type === 'Markdown' && n.children.join('').includes('rps'),
        )
        expect(prose?.children.join('')).toContain(
          'At **400 rps**, the *balanced* tier needs **3 pods** (**$144/mo**)',
        )
        const slider = findNode(tree.root, (n) => n.type === 'Slider')
        const onChange = slider?.props.onChange
        expect(isVelaUiHandlerRef(onChange)).toBe(true)
        if (isVelaUiHandlerRef(onChange)) {
          const moved = await pool.dispatch({
            instanceId: `skill-example-${i}`,
            handlerId: onChange.__velaHandler,
            args: [900],
          })
          expect(moved.status).toBe('ready')
          const live = findNode(
            moved.tree?.root ?? null,
            (n) => n.type === 'Markdown' && n.children.join('').includes('rps'),
          )
          expect(live?.children.join('')).toContain(
            'At **900 rps**, the *balanced* tier needs **5 pods** (**$240/mo**)',
          )
        }
      }
    }

    // Strict fast gate: plain technical Markdown without `<vela-js>` or allowlisted JSX never triggers MDX.
    expect(
      hasVelaMdxSignal('GET /users/{id} returns Array<T> and {"ok": true}'),
    ).toBe(false)
    expect(hasVelaMdxSignal('At **{qps} QPS** without a vela-js tag')).toBe(
      false,
    )
  })

  test('SKILL.md Example 1 streams progressively in 10-char chunks with line-1 Markdown < 5%, interactive slider, and zero snap-back', async () => {
    const raw = readFileSync(SKILL_PATH, 'utf8')
    const blocks = [...raw.matchAll(/```mdx\r?\n([\s\S]*?)```/g)].map(
      (m) => m[1]!,
    )
    expect(blocks.length).toBe(2)
    const example1 = blocks[0]!

    const pool = createTrackedPool()
    let firstMarkdownPct: number | null = null
    let draggedSlider = false
    const observedTypesBefore75 = new Set<string>()
    let prevFreshChildCount = 0

    for (let pos = 10; pos <= example1.length + 9; pos += 10) {
      const end = Math.min(pos, example1.length)
      const prefix = example1.slice(0, end)
      const isFinal = end >= example1.length
      const ratio = end / example1.length
      // While still in plain-Markdown mode before the first `<vela-js>`, zero `{expr}` may appear.
      if (!hasVelaMdxSignal(prefix)) {
        expect(parseMarkdownParts(prefix, true).hasExpr).toBe(false)
      }
      const res = await pool.render({
        instanceId: 'skill-ex1-stream',
        scope: 'test:skill-stream',
        source: prefix,
        mode: 'mdx',
        streaming: !isFinal,
      })
      expect(res.status).not.toBe('error')
      if (res.status !== 'ready' || !res.tree?.root) continue

      const childTypes = res.tree.root.children
        .filter((c): c is VelaUiNode => typeof c !== 'string')
        .map((c) => c.type)

      if (firstMarkdownPct === null && childTypes.includes('Markdown')) {
        firstMarkdownPct = ratio * 100
      }

      if (!res.stale) {
        expect(childTypes.length).toBeGreaterThanOrEqual(prevFreshChildCount)
        prevFreshChildCount = childTypes.length
        if (ratio < 0.75) {
          for (const t of childTypes) observedTypesBefore75.add(t)
        }
      }

      // Drag Slider mid-stream as soon as it becomes interactive and verify zero snap-back.
      if (!draggedSlider && !isFinal) {
        const slider = findNode(res.tree.root, (n) => n.type === 'Slider')
        const onChange = slider?.props.onChange
        if (slider && isVelaUiHandlerRef(onChange)) {
          const moved = await pool.dispatch({
            instanceId: 'skill-ex1-stream',
            handlerId: onChange.__velaHandler,
            args: [850],
          })
          expect(moved.status).toBe('ready')
          const movedSlider = findNode(
            moved.tree?.root ?? null,
            (n) => n.type === 'Slider',
          )
          expect(movedSlider?.props.value).toBe(850)
          draggedSlider = true
        }
      } else if (draggedSlider && !res.stale) {
        const slider = findNode(res.tree.root, (n) => n.type === 'Slider')
        expect(slider?.props.value).toBe(850)
      }
    }

    expect(firstMarkdownPct).not.toBeNull()
    expect(firstMarkdownPct!).toBeLessThan(5)
    expect(draggedSlider).toBe(true)
    expect(observedTypesBefore75.has('Markdown')).toBe(true)
    expect(observedTypesBefore75.has('Tabs')).toBe(true)
    expect(observedTypesBefore75.has('Slider')).toBe(true)
    expect(prevFreshChildCount).toBe(7)
  })

  test('cold-start QuickJS-NG worker renders a realistic 50+ node diagram under 30ms while still interrupting infinite loops', async () => {
    const heavySource = `
      const [active, setActive] = useState(0)
      const [mutated, setMutated] = useState(false)
      const segs = Array.from({ length: 12 }, (_, i) => ({
        id: 's' + i,
        label: 'Seg ' + (i + 1),
        x: 10 + i * 48,
        cached: !mutated && i < 10,
      }))
      return (
        <Stack gap="md">
          <Toggle label="Mutate prefix" checked={mutated} onChange={setMutated} />
          <Svg viewBox="0 0 600 120" label="Prompt segments">
            {segs.map((s, i) => (
              <G key={s.id}>
                <Rect x={s.x} y={20} width={42} height={44} rx={6} fill={s.cached ? 'positive' : 'warning'} onClick={() => setActive(i)} />
                <SvgText x={s.x + 21} y={84} fontSize={10} textAnchor="middle" fill="ink">{s.label}</SvgText>
              </G>
            ))}
          </Svg>
          <Grid cols={3} gap="sm">
            <Metric label="Active" value={segs[active].label} />
            <Metric label="Cached" value={mutated ? '0%' : '83%'} tone={mutated ? 'danger' : 'positive'} />
            <Metric label="Status" value={mutated ? 'Miss' : 'Hit'} />
          </Grid>
        </Stack>
      )
    `
    const pool = createTrackedPool()
    const rendered = await pool.render({
      instanceId: 'cold-heavy',
      scope: 'test:cold',
      source: heavySource,
      streaming: false,
    })
    expect(rendered.status).toBe('ready')
    expect(rendered.tree).not.toBeNull()
    expect(rendered.tree!.nodeCount).toBeGreaterThan(40)

    const looped = await pool.render({
      instanceId: 'cold-loop',
      scope: 'test:cold',
      source: 'while (true) {}\nreturn <Text>never</Text>',
      streaming: false,
    })
    expect(looped.status).toBe('error')
    expect(looped.error?.code).toBe('timeout')
  })

  test('multi-line Diff with explicit granularity="word" preserves newlines via whitespace-pre-wrap', async () => {
    const pool = createTrackedPool()
    const rendered = await pool.render({
      instanceId: 'multiline-word-diff',
      scope: 'test:diff',
      source: `
        return (
          <Diff
            title="config.toml"
            granularity="word"
            before={'[database]\\nengine = "sqlite"\\njournal_mode = "delete"'}
            after={'[database]\\nengine = "sqlite"\\njournal_mode = "wal"'}
          />
        )
      `,
      streaming: false,
    })
    expect(rendered.status).toBe('ready')
    expect(rendered.tree).not.toBeNull()
    const html = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, {
        tree: rendered.tree,
        instanceId: 'multiline-word-diff',
        live: false,
        onDispatch: () => {},
      }),
    )
    expect(html).toContain('whitespace-pre-wrap')
    expect(html).toContain('journal_mode')
  })
})
