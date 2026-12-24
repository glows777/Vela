/**
 * Pure Node model for the floating Desktop Alert HUD: card stack (max 3),
 * hover-pausing countdown math, markdown preview stripping, theme token
 * resolution, and cursor-display top-right bounds calculation.
 *
 * Kept free of `electron` imports so every state transition can be tested
 * directly under Bun.
 */

import type { RuntimeEvent } from '@glows777/vela'
import tokens from '../../design/tokens.json'
import type { Message } from '../shared/bridge.ts'
import { normalizeHerdrEngine } from '../shared/herdr.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../shared/i18n/index.ts'
import {
  extractEvaluatedVelaUiText,
  type MdxPreviewRenderer,
} from '../shared/intelligent-ui/mdx-preview.ts'
import {
  extractMdxFallbackMarkdown,
  hasVelaMdxSignal,
} from '../shared/intelligent-ui/mdx-scanner.ts'
import { VELA_UI_LIMITS } from '../shared/intelligent-ui/types.ts'
import type {
  NotificationHudCardPayload,
  NotificationHudEngine,
  NotificationHudState,
  NotificationHudThemeVars,
} from '../shared/notification-hud.ts'
import {
  isThemePreset,
  normalizeThemeAccent,
  parseHexRgb,
  resolveThemeTokenOverrides,
  type ThemeAppearanceOptions,
} from '../shared/theme-engine.ts'
import {
  DEFAULT_THEME_PRESET,
  type ResolvedThemeMode,
} from '../shared/theme-palettes.ts'
import { isArtifactPopoutWindow } from './artifacts/popout-model.ts'
import { extractMessageText } from './runtime-session-history.ts'

const hudWindows = new WeakSet<object>()

/** Registers an internal floating Alert HUD overlay window so main-window loops exclude it. */
export function registerNotificationHudWindow(window: object): void {
  hudWindows.add(window)
}

/** True when `window` is an internal floating Alert HUD overlay rather than a main Vela window. */
export function isNotificationHudWindow(
  window: object | null | undefined,
): boolean {
  return Boolean(window && hudWindows.has(window))
}

/** Filters an Electron window list down to live main Vela windows, excluding Alert HUD overlays and Artifact pop-outs. */
export function filterMainWindows<T extends { isDestroyed?: () => boolean }>(
  windows: readonly T[],
): T[] {
  return windows.filter(
    (win) =>
      !win.isDestroyed?.() &&
      !hudWindows.has(win) &&
      !isArtifactPopoutWindow(win),
  )
}

export const MAX_HUD_CARDS = 3
export const HUD_DURATION_DONE_MS = 8_000
export const HUD_DURATION_ATTENTION_MS = 15_000
export const HUD_PREVIEW_TIMEOUT_MS = 500
const HUD_MDX_EVAL_TIMEOUT_MS = 320

export const HUD_CARD_WIDTH = 384
export const HUD_WINDOW_PAD_X = 12
export const HUD_WINDOW_PAD_TOP = 12
export const HUD_WINDOW_PAD_BOTTOM = 20
export const HUD_CARD_GAP = 10
export const HUD_WINDOW_WIDTH = HUD_CARD_WIDTH + HUD_WINDOW_PAD_X * 2

const MAX_PREVIEW_CACHE_ENTRIES = 128

const KNOWN_HUD_ENGINES = new Set<NotificationHudEngine>([
  'agy',
  'claude',
  'codex',
  'pi',
  'vela',
])

const SHELL_ENGINE_NAMES = new Set<string>([
  'shell',
  'zsh',
  'bash',
  'sh',
  'fish',
  'nu',
  'nushell',
  'pwsh',
  'tcsh',
  'csh',
  'ksh',
  'dash',
  'login',
])

const HUD_ENGINE_LABELS: Readonly<Record<NotificationHudEngine, string>> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'pi',
  vela: 'Vela',
  shell: 'Terminal',
}

const LEADING_SPINNER_RE = /^[✳✽✢✶✻✺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠐⠂⠈⠁]\s+/
const BRAND_SEP = '(?:\\s*[·•|]\\s*|:\\s+|\\s+[-—–]\\s+)'
const TITLE_BRAND_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:antigravity(?:\\s+cli)?|agy(?:\\s+cli)?)${BRAND_SEP}`, 'i'),
  new RegExp(`^(?:claude(?:\\s+code)?(?:\\s+cli)?)${BRAND_SEP}`, 'i'),
  new RegExp(`^(?:openai\\s+)?codex(?:\\s+cli)?${BRAND_SEP}`, 'i'),
  new RegExp(`^(?:pi(?:\\s+coding\\s+agent|\\s+cli)?)${BRAND_SEP}`, 'i'),
  new RegExp(`^vela(?:\\s+cli)?${BRAND_SEP}`, 'i'),
]

export type HudWorkArea = {
  x: number
  y: number
  width: number
  height: number
}

export type NotificationHudPushInput = {
  engine: NotificationHudEngine
  title: string
  body: string
  subtitle: string
  state: NotificationHudState
  stateLabel?: string
  durationMs?: number
}

export function resolveHudEngine(raw?: string | null): NotificationHudEngine {
  const normalized = normalizeHerdrEngine(raw)
  if (
    normalized &&
    KNOWN_HUD_ENGINES.has(normalized as NotificationHudEngine)
  ) {
    return normalized as NotificationHudEngine
  }
  return 'shell'
}

export function hudEngineDisplayName(
  engine: NotificationHudEngine,
  raw?: string | null,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  if (engine !== 'shell') return HUD_ENGINE_LABELS[engine]
  const shellLabel = createTranslator(locale)('main.hud.engine.shell')
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return shellLabel
  const normalized = normalizeHerdrEngine(trimmed)
  if (
    SHELL_ENGINE_NAMES.has(trimmed.toLowerCase()) ||
    (normalized && SHELL_ENGINE_NAMES.has(normalized))
  ) {
    return shellLabel
  }
  return normalized ?? trimmed
}

export function stripHudTitlePrefix(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  if (!trimmed) return ''
  let current = trimmed
  const withoutSpinner = current.replace(LEADING_SPINNER_RE, '').trim()
  if (withoutSpinner && withoutSpinner !== current) {
    current = withoutSpinner
  }
  for (const pattern of TITLE_BRAND_PREFIX_PATTERNS) {
    const next = current.replace(pattern, '').trim()
    if (next !== current) return next || current
  }
  return current || trimmed
}

export function defaultHudStateLabel(
  state: NotificationHudState,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const t = createTranslator(locale)
  if (state === 'done') return t('main.hud.state.done')
  if (state === 'error') return t('main.hud.state.error')
  return t('main.hud.state.blocked')
}

function extractMdxPreviewText(text: string): string | null {
  const hasSignal =
    hasVelaMdxSignal(text) ||
    (text.endsWith('<vela-js') && hasVelaMdxSignal(`${text}>`))
  return hasSignal ? extractMdxFallbackMarkdown(text, true) : null
}

/** Strips markdown formatting, MDX runtime/JSX source, and HTML tags into a compact single-block plain-text preview. */
export function formatNotificationPreview(raw: string, maxChars = 320): string {
  if (!raw || typeof raw !== 'string') return ''
  const cap = Math.max(4096, maxChars * 16)
  const bounded = raw.length > cap ? raw.slice(0, cap) : raw
  let text = bounded.replace(/\r\n?/g, '\n')
  const mdxProse = extractMdxPreviewText(text)
  if (mdxProse !== null) text = mdxProse
  // Strip fenced code delimiters while keeping brief code snippets legible.
  text = text.replace(/^[ \t]*```[^\n]*$/gm, ' ')
  text = text.replace(/^[ \t]*~~~[^\n]*$/gm, ' ')
  // Remove HTML tags (e.g. <details>, <summary>, <br>, <img>) without mangling TypeScript generics like Array<T>.
  text = text.replace(
    /<\/[A-Za-z][A-Za-z0-9-]*\s*>|(?<![\w$])<[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?\/?>/g,
    ' ',
  )
  // Convert markdown images ![alt](url) -> alt, links [label](url) -> label.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Strip horizontal rules, headings, blockquotes, and list bullets.
  text = text.replace(/^[ \t]*([-*_])\1{2,}[ \t]*$/gm, ' ')
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
  text = text.replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, '')
  text = text.replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, '')
  // Unwrap inline code and emphasis markers without corrupting snake_case words.
  text = text.replace(/`([^`]+)`/g, '$1')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  text = text.replace(/(^|[^\w])__([^_]+)__(?=$|[^\w])/g, '$1$2')
  text = text.replace(/\*([^*\n]+)\*/g, '$1')
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g, '$1$2')
  // Collapse whitespace into a single clean flow for 4-line clamping.
  text = text.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars
    .slice(0, Math.max(1, maxChars - 1))
    .join('')
    .trimEnd()}…`
}

/**
 * Formats an assistant notification preview, optionally evaluating full-message
 * Vela MDX initial state via QuickJS so forward-referenced `{expr}` values show
 * real computed figures instead of `…`, falling back cleanly on timeout/error.
 */
export async function formatEvaluatedNotificationPreview(
  raw: string,
  renderMdx?: MdxPreviewRenderer,
  maxChars = 320,
  evalTimeoutMs = HUD_MDX_EVAL_TIMEOUT_MS,
): Promise<string> {
  if (!raw || typeof raw !== 'string') return ''
  const normalized = raw.replace(/\r\n?/g, '\n')
  if (
    renderMdx &&
    normalized.length <= VELA_UI_LIMITS.maxSourceBytes &&
    hasVelaMdxSignal(normalized)
  ) {
    const tree = await resolveWithTimeout(
      () => Promise.resolve(renderMdx(normalized)).then((t) => t ?? undefined),
      evalTimeoutMs,
    )
    const evaluated = extractEvaluatedVelaUiText(tree)
    if (evaluated.trim()) {
      return formatNotificationPreview(evaluated, maxChars)
    }
  }
  return formatNotificationPreview(normalized, maxChars)
}

function collectAssistantPreviewCandidates(
  messages: readonly Pick<Message, 'role' | 'text' | 'blocks'>[],
): string[] {
  const candidates: string[] = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!
    if (msg.role === 'user') break
    if (msg.role !== 'assistant') continue
    if (msg.text) candidates.push(msg.text)
    if (msg.blocks?.length) {
      const joined = msg.blocks
        .filter((block) => block.type === 'text')
        .map((block) => ('text' in block ? block.text : ''))
        .join('\n')
      if (joined) candidates.push(joined)
    }
  }
  return candidates
}

/**
 * Extracts the latest assistant plain-text preview from chronological messages.
 * Stops walking backward at the most recent user message so an earlier turn's
 * reply is never recycled when the newest turn had only tool output.
 */
export function extractLatestAssistantPreview(
  messages: readonly Pick<Message, 'role' | 'text' | 'blocks'>[],
): string | undefined {
  for (const candidate of collectAssistantPreviewCandidates(messages)) {
    const formatted = formatNotificationPreview(candidate)
    if (formatted) return formatted
  }
  return undefined
}

/** Async counterpart to `extractLatestAssistantPreview` evaluating initial MDX state when `renderMdx` is provided. */
export async function extractLatestAssistantPreviewAsync(
  messages: readonly Pick<Message, 'role' | 'text' | 'blocks'>[],
  renderMdx?: MdxPreviewRenderer,
  maxChars = 320,
): Promise<string | undefined> {
  if (!renderMdx) return extractLatestAssistantPreview(messages)
  for (const candidate of collectAssistantPreviewCandidates(messages)) {
    const formatted = await formatEvaluatedNotificationPreview(
      candidate,
      renderMdx,
      maxChars,
    )
    if (formatted) return formatted
  }
  return undefined
}

function setBoundedPreviewCache(
  cache: Map<string, string>,
  sessionId: string,
  value: string,
): void {
  cache.delete(sessionId)
  if (cache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(sessionId, value)
}

/** Tracks the latest assistant plain-text (and optional raw MDX) preview per Vela session from durable runtime events. */
export function observeRuntimeAssistantPreview(
  cache: Map<string, string>,
  event: RuntimeEvent,
  rawMdxCache?: Map<string, string>,
): void {
  if (event.type === 'run_started' || event.type === 'session_reset') {
    cache.delete(event.sessionId)
    rawMdxCache?.delete(event.sessionId)
    return
  }
  if (
    event.type !== 'message_committed' ||
    event.customType ||
    event.display === false ||
    event.message.role !== 'assistant'
  ) {
    return
  }
  const raw = extractMessageText(event.message.content)
  if (!raw.trim()) return
  const preview = formatNotificationPreview(raw)
  if (hasVelaMdxSignal(raw)) {
    if (rawMdxCache && raw.length <= VELA_UI_LIMITS.maxSourceBytes) {
      setBoundedPreviewCache(rawMdxCache, event.sessionId, raw)
    } else {
      rawMdxCache?.delete(event.sessionId)
    }
    if (preview) {
      setBoundedPreviewCache(cache, event.sessionId, preview)
    } else {
      cache.delete(event.sessionId)
    }
    return
  }
  rawMdxCache?.delete(event.sessionId)
  if (preview) {
    setBoundedPreviewCache(cache, event.sessionId, preview)
  } else {
    cache.delete(event.sessionId)
  }
}

/** Resolves an async preview callback with a strict timeout and leak-free timer cleanup. */
export async function resolveWithTimeout<T>(
  task: () => Promise<T | undefined>,
  timeoutMs = HUD_PREVIEW_TIMEOUT_MS,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve()
        .then(task)
        .catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

type TokenRecord = Record<string, Record<ResolvedThemeMode, string> | string>

function baseToken(key: string, mode: ResolvedThemeMode): string {
  const entry = (tokens.tokens as TokenRecord)[key]
  if (typeof entry === 'string') return entry
  return entry?.[mode] ?? ''
}

function hexWithAlpha(hex: string, alpha: number, fallback: string): string {
  const rgb = parseHexRgb(hex)
  if (!rgb) return fallback
  const r = Math.round(rgb[0] * 255)
  const g = Math.round(rgb[1] * 255)
  const b = Math.round(rgb[2] * 255)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** Resolves CSS variables matching Vela's active preset, custom accent, and light/dark/high-contrast mode. */
export function resolveHudThemeVars(
  resolvedMode: ResolvedThemeMode,
  appearance?: ThemeAppearanceOptions,
): NotificationHudThemeVars {
  const overrides = resolveThemeTokenOverrides(resolvedMode, appearance)
  const pick = (key: string): string => {
    const override = overrides?.[key as keyof typeof overrides]
    return override ?? baseToken(key, resolvedMode)
  }

  const paper = pick('vela-paper')
  const ink = pick('vela-ink')
  const hairline = pick('vela-hairline')
  const liveDot = pick('vela-live-dot')
  const isDark = resolvedMode === 'dark'
  const isHighContrast = resolvedMode === 'high-contrast'

  const hudBg = isHighContrast
    ? paper
    : hexWithAlpha(
        paper,
        isDark ? 0.92 : 0.94,
        isDark ? 'rgba(22, 32, 30, 0.92)' : 'rgba(255, 255, 255, 0.94)',
      )
  const hudBorder = isHighContrast
    ? pick('vela-border-strong')
    : isDark
      ? 'rgba(255, 255, 255, 0.13)'
      : hexWithAlpha(ink, 0.11, hairline)
  const hudShadow = isHighContrast
    ? `0 16px 36px rgba(10, 34, 36, 0.24), 0 0 0 1px ${pick('vela-border-strong')}`
    : isDark
      ? '0 22px 52px -10px rgba(0, 0, 0, 0.64), 0 4px 14px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.06)'
      : `0 18px 44px -10px ${hexWithAlpha(ink, 0.2, 'rgba(12, 30, 30, 0.20)')}, 0 4px 12px ${hexWithAlpha(ink, 0.08, 'rgba(12, 30, 30, 0.08)')}, 0 0 0 0.5px ${hexWithAlpha(ink, 0.1, 'rgba(18, 47, 48, 0.10)')}`
  const hudShadowHover = isHighContrast
    ? hudShadow
    : isDark
      ? '0 24px 56px -8px rgba(0, 0, 0, 0.72), 0 4px 16px rgba(0, 0, 0, 0.40), inset 0 1px 0 rgba(255, 255, 255, 0.08)'
      : `0 22px 50px -8px ${hexWithAlpha(ink, 0.24, 'rgba(0, 0, 0, 0.24)')}, 0 4px 14px ${hexWithAlpha(ink, 0.1, 'rgba(0, 0, 0, 0.10)')}, 0 0 0 0.5px ${hudBorder}`
  const activePreset = isThemePreset(appearance?.themePreset)
    ? appearance.themePreset
    : DEFAULT_THEME_PRESET
  const isMono =
    !normalizeThemeAccent(appearance?.themeAccent) && activePreset === 'mono'
  const hudBar = isHighContrast
    ? ink
    : isDark
      ? hexWithAlpha(
          isMono ? ink : liveDot,
          isMono ? 0.36 : 0.52,
          'rgba(127, 220, 164, 0.52)',
        )
      : hexWithAlpha(ink, 0.24, 'rgba(18, 47, 48, 0.24)')
  const hudBarTrack = pick('vela-fill-quiet')

  return {
    '--vela-white': pick('vela-white'),
    '--vela-paper': paper,
    '--vela-sidebar': pick('vela-sidebar'),
    '--vela-hairline': hairline,
    '--vela-subtle': pick('vela-subtle'),
    '--vela-muted': pick('vela-muted'),
    '--vela-ink': ink,
    '--vela-live-dot': liveDot,
    '--vela-live-soft': pick('vela-live-soft'),
    '--vela-accent': pick('vela-accent'),
    '--vela-accent-ink': pick('vela-accent-ink'),
    '--vela-accent-soft': pick('vela-accent-soft'),
    '--vela-nav-selected': pick('vela-nav-selected'),
    '--vela-on-nav-selected': pick('vela-on-nav-selected'),
    '--vela-fill-quiet': hudBarTrack,
    '--hud-bg': hudBg,
    '--hud-border': hudBorder,
    '--hud-shadow': hudShadow,
    '--hud-shadow-hover': hudShadowHover,
    '--hud-bar': hudBar,
    '--hud-bar-track': hudBarTrack,
  }
}

/** Estimates a single HUD card height in CSS pixels before the DOM reports its exact height. */
function estimateHudCardHeight(
  card: Pick<NotificationHudCardPayload, 'body' | 'subtitle'>,
): number {
  const body = card.body.trim()
  // Account for wider CJK glyphs (~22 chars/line) vs Latin (~42 chars/line).
  let weightedLen = 0
  for (const ch of body) {
    weightedLen += ch.charCodeAt(0) > 0x2e7f ? 1.85 : 1
  }
  const lines = body ? Math.max(1, Math.min(4, Math.ceil(weightedLen / 42))) : 1
  const subtitleHeight = card.subtitle.trim() ? 20 : 0
  return 58 + lines * 19 + subtitleHeight
}

/**
 * Computes top-right overlay window bounds inside `workArea`, maintaining a 12px
 * visual card inset from the top-right screen edges and clamping to display limits.
 */
export function computeHudBounds(
  workArea: HudWorkArea,
  cards: readonly Pick<NotificationHudCardPayload, 'body' | 'subtitle'>[],
  measuredStackHeight?: number,
): HudWorkArea {
  const width = Math.max(1, Math.min(HUD_WINDOW_WIDTH, workArea.width))
  const estimatedStackHeight =
    cards.length === 0
      ? 0
      : cards.reduce((sum, card) => sum + estimateHudCardHeight(card), 0) +
        HUD_CARD_GAP * Math.max(0, cards.length - 1)
  const stackHeight =
    typeof measuredStackHeight === 'number' &&
    Number.isFinite(measuredStackHeight) &&
    measuredStackHeight > 0
      ? Math.ceil(measuredStackHeight)
      : estimatedStackHeight
  const rawHeight =
    stackHeight > 0
      ? stackHeight + HUD_WINDOW_PAD_TOP + HUD_WINDOW_PAD_BOTTOM
      : 1
  const height = Math.max(1, Math.min(rawHeight, workArea.height))
  const x = Math.max(
    workArea.x,
    Math.round(workArea.x + workArea.width - width),
  )
  const y = Math.round(workArea.y)
  return { x, y, width, height }
}

type StoredHudCard = NotificationHudCardPayload & {
  lastTickMs: number
}

/** Pure state machine managing stacked HUD cards, max-3 eviction, and hover-pausing countdowns. */
export class NotificationHudStore {
  private readonly items: StoredHudCard[] = []
  private nextSeq = 1
  private readonly nowFn: () => number

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn
  }

  get size(): number {
    return this.items.length
  }

  push(
    input: NotificationHudPushInput,
    nowMs = this.nowFn(),
  ): {
    card: NotificationHudCardPayload
    evicted: NotificationHudCardPayload[]
  } {
    this.advanceTimers(nowMs)
    const durationMs =
      input.durationMs ??
      (input.state === 'done'
        ? HUD_DURATION_DONE_MS
        : HUD_DURATION_ATTENTION_MS)
    const card: StoredHudCard = {
      id: `hud-${this.nextSeq++}`,
      engine: input.engine,
      title: input.title,
      body: input.body,
      subtitle: input.subtitle,
      state: input.state,
      stateLabel: input.stateLabel ?? defaultHudStateLabel(input.state),
      durationMs,
      remainingMs: durationMs,
      paused: false,
      createdAtMs: nowMs,
      lastTickMs: nowMs,
    }
    this.items.unshift(card)
    const evicted: NotificationHudCardPayload[] = []
    while (this.items.length > MAX_HUD_CARDS) {
      const dropped = this.items.pop()
      if (dropped) evicted.push(this.toPayload(dropped))
    }
    return { card: this.toPayload(card), evicted }
  }

  setHovered(id: string, hovered: boolean, nowMs = this.nowFn()): boolean {
    this.advanceTimers(nowMs)
    const item = this.items.find((entry) => entry.id === id)
    if (!item || item.paused === hovered) return false
    item.paused = hovered
    item.lastTickMs = nowMs
    return true
  }

  dismiss(id: string): NotificationHudCardPayload | undefined {
    const idx = this.items.findIndex((entry) => entry.id === id)
    if (idx < 0) return undefined
    const [removed] = this.items.splice(idx, 1)
    return removed ? this.toPayload(removed) : undefined
  }

  relabelStates(locale: SupportedLocale): void {
    for (const item of this.items) {
      item.stateLabel = defaultHudStateLabel(item.state, locale)
    }
  }

  resumeAll(nowMs = this.nowFn()): boolean {
    this.advanceTimers(nowMs)
    let resumed = false
    for (const item of this.items) {
      if (!item.paused) continue
      item.paused = false
      item.lastTickMs = nowMs
      resumed = true
    }
    return resumed
  }

  clear(): NotificationHudCardPayload[] {
    return this.items.splice(0).map((entry) => this.toPayload(entry))
  }

  tick(nowMs = this.nowFn()): NotificationHudCardPayload[] {
    this.advanceTimers(nowMs)
    const expired: NotificationHudCardPayload[] = []
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      if (this.items[i]!.remainingMs <= 0) {
        const [removed] = this.items.splice(i, 1)
        if (removed) expired.push(this.toPayload(removed))
      }
    }
    return expired
  }

  nextExpiryDelayMs(nowMs = this.nowFn()): number | null {
    this.advanceTimers(nowMs)
    let minDelay: number | null = null
    for (const item of this.items) {
      if (item.paused) continue
      const remaining = Math.max(0, item.remainingMs)
      if (minDelay === null || remaining < minDelay) {
        minDelay = remaining
      }
    }
    return minDelay
  }

  snapshot(nowMs = this.nowFn()): NotificationHudCardPayload[] {
    this.advanceTimers(nowMs)
    return this.items.map((entry) => this.toPayload(entry))
  }

  private advanceTimers(nowMs: number): void {
    for (const item of this.items) {
      const dt = Math.max(0, nowMs - item.lastTickMs)
      if (!item.paused && dt > 0) {
        item.remainingMs = Math.max(0, item.remainingMs - dt)
      }
      item.lastTickMs = nowMs
    }
  }

  private toPayload(item: StoredHudCard): NotificationHudCardPayload {
    return {
      id: item.id,
      engine: item.engine,
      title: item.title,
      body: item.body,
      subtitle: item.subtitle,
      state: item.state,
      stateLabel: item.stateLabel,
      durationMs: item.durationMs,
      remainingMs: item.remainingMs,
      paused: item.paused,
      createdAtMs: item.createdAtMs,
    }
  }
}
