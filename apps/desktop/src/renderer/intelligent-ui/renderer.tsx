/**
 * `VelaUiTreeRenderer`, calm jargon-free `VelaUiErrorCard`, and Style A (Frameless)
 * `VelaUiSurface` wrapper for Vela Intelligent UI.
 *
 * Uses `node.key` directly as React reconciliation key and preserves stable wrapper
 * structure across `live: true -> false` transitions so live updates patch in-place
 * with zero slider snap-back and zero input focus loss.
 */

import { type ReactNode, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { scanVelaMdx } from '../../shared/intelligent-ui/mdx-scanner.ts'
import {
  VELA_UI_LIMITS,
  type VelaUiChild,
  type VelaUiCompileMode,
  type VelaUiError,
  type VelaUiNode,
  type VelaUiTree,
} from '../../shared/intelligent-ui/types.ts'
import { useLiveMotionScope } from '../components/live-motion-context.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { FluidSlot, VelaUiPreparing } from './fluid-slot.tsx'
import { VelaChart } from './primitive-chart.tsx'
import { VelaMarkdown } from './primitive-markdown.tsx'
import { VelaDiff, VelaSteps, VelaTable } from './primitives-data.tsx'
import {
  VelaButton,
  VelaChoice,
  VelaInput,
  VelaSelect,
  VelaSlider,
  VelaTabs,
  VelaToggle,
} from './primitives-interactive.tsx'
import {
  VelaBadge,
  VelaCard,
  VelaDivider,
  VelaGrid,
  VelaHeading,
  VelaMetric,
  VelaRow,
  VelaStack,
  VelaText,
} from './primitives-layout.tsx'
import { VelaSvg } from './primitives-svg.tsx'
import type { VelaUiDispatch } from './tokens.ts'

const MAX_RENDER_DEPTH = VELA_UI_LIMITS.maxDepth

function renderNode(
  node: VelaUiNode,
  onDispatch: VelaUiDispatch,
  depth: number,
  mdxMode: boolean,
  live: boolean,
): ReactNode {
  if (depth > MAX_RENDER_DEPTH) return null

  const renderChildren = (): ReactNode => {
    if (node.children.length === 0) return null
    return node.children.map((child: VelaUiChild) =>
      typeof child === 'string'
        ? child
        : renderNode(child, onDispatch, depth + 1, mdxMode, live),
    )
  }

  switch (node.type) {
    // Layout (4)
    case 'Stack':
      return (
        <VelaStack key={node.key} props={node.props}>
          {renderChildren()}
        </VelaStack>
      )
    case 'Row':
      return (
        <VelaRow key={node.key} props={node.props}>
          {renderChildren()}
        </VelaRow>
      )
    case 'Grid':
      return (
        <VelaGrid key={node.key} props={node.props}>
          {renderChildren()}
        </VelaGrid>
      )
    case 'Divider':
      return <VelaDivider key={node.key} props={node.props} />

    // Information (6)
    case 'Card':
      return (
        <VelaCard key={node.key} props={node.props}>
          {renderChildren()}
        </VelaCard>
      )
    case 'Heading':
      return (
        <VelaHeading key={node.key} props={node.props}>
          {renderChildren()}
        </VelaHeading>
      )
    case 'Text':
      return (
        <VelaText key={node.key} props={node.props}>
          {renderChildren()}
        </VelaText>
      )
    case 'Markdown':
      return (
        <VelaMarkdown
          key={node.key}
          props={node.props}
          nodeChildren={node.children}
          mdxMode={mdxMode}
          streaming={live}
        />
      )
    case 'Metric':
      return <VelaMetric key={node.key} props={node.props} />
    case 'Badge':
      return (
        <VelaBadge key={node.key} props={node.props}>
          {renderChildren()}
        </VelaBadge>
      )

    // Data & Visualization (4)
    case 'Table':
      return <VelaTable key={node.key} props={node.props} />
    case 'Chart':
      return <VelaChart key={node.key} props={node.props} />
    case 'Diff':
      return (
        <VelaDiff key={node.key} props={node.props} onDispatch={onDispatch} />
      )
    case 'Steps':
      return (
        <VelaSteps key={node.key} props={node.props} onDispatch={onDispatch} />
      )

    // Interaction & Decision (7)
    case 'Tabs':
      return (
        <VelaTabs key={node.key} props={node.props} onDispatch={onDispatch} />
      )
    case 'Slider':
      return (
        <VelaSlider key={node.key} props={node.props} onDispatch={onDispatch} />
      )
    case 'Toggle':
      return (
        <VelaToggle key={node.key} props={node.props} onDispatch={onDispatch} />
      )
    case 'Input':
      return (
        <VelaInput key={node.key} props={node.props} onDispatch={onDispatch} />
      )
    case 'Select':
      return (
        <VelaSelect key={node.key} props={node.props} onDispatch={onDispatch} />
      )
    case 'Choice':
      return (
        <VelaChoice key={node.key} props={node.props} onDispatch={onDispatch} />
      )
    case 'Button':
      return (
        <VelaButton key={node.key} props={node.props} onDispatch={onDispatch}>
          {renderChildren()}
        </VelaButton>
      )

    // Controlled Svg root (nested SVG elements only render inside VelaSvg)
    case 'Svg':
      return (
        <VelaSvg
          key={node.key}
          node={node}
          onDispatch={onDispatch}
          depth={depth}
          maxDepth={MAX_RENDER_DEPTH}
        />
      )

    default:
      return null
  }
}

export interface VelaUiTreeRendererProps {
  tree: VelaUiTree | null
  /** Stable identifier scoping FluidSlot entrance claims for this block instance. */
  instanceId?: string
  /** True while the owning assistant message is actively streaming. */
  live?: boolean
  /** Compiler input mode (`mdx` enables standard syntax-highlighted code blocks & read-only Mermaid). */
  mode?: VelaUiCompileMode
  /** Invoked when the user triggers a primitive event handler (`VelaUiHandlerRef`). */
  onDispatch: VelaUiDispatch
}

/**
 * Renders a serialized `VelaUiTree` using canonical Vela native primitives.
 * Top-level children of a root `Stack` (or a non-Stack root) always render inside
 * stable `FluidSlot` wrappers keyed by `node.key`, so streaming arrivals glide in
 * smoothly (`0fr -> 1fr`) while existing sliders/inputs never remount or lose focus.
 */
export function VelaUiTreeRenderer({
  tree,
  instanceId = 'iui',
  live = false,
  mode,
  onDispatch,
}: VelaUiTreeRendererProps) {
  const liveMotion = useLiveMotionScope()
  const root = tree?.root
  if (!root) return null

  const mdxMode = mode === 'mdx' || root.props.__mdxRoot === true
  const streamingMotion = live && liveMotion.allowLiveMotion

  if (root.type === 'Stack') {
    let textOrdinal = 0
    const slots = root.children.map((child) => {
      if (typeof child === 'string') {
        const key = `${root.key}/text[${textOrdinal++}]`
        return { kind: 'text' as const, key, text: child }
      }
      return { kind: 'node' as const, key: child.key, node: child }
    })

    return (
      <div
        key={instanceId}
        data-vela-ui-tree="true"
        data-vela-ui-streaming={streamingMotion ? 'true' : undefined}
        className="min-w-0"
      >
        <VelaStack key={root.key} props={root.props}>
          {slots.map((slot) =>
            slot.kind === 'text' ? (
              <FluidSlot
                key={`${instanceId}:${slot.key}`}
                slotKey={`${instanceId}:${slot.key}`}
                live={live}
              >
                <p className="m-0 text-[length:calc(var(--vela-chat-text-size)-0.5px)] leading-[1.55] text-ink select-text">
                  {slot.text}
                </p>
              </FluidSlot>
            ) : (
              <FluidSlot
                key={`${instanceId}:${slot.key}`}
                slotKey={`${instanceId}:${slot.key}`}
                live={live}
              >
                {renderNode(slot.node, onDispatch, 1, mdxMode, live)}
              </FluidSlot>
            ),
          )}
        </VelaStack>
      </div>
    )
  }

  return (
    <div
      key={instanceId}
      data-vela-ui-tree="true"
      data-vela-ui-streaming={streamingMotion ? 'true' : undefined}
      className="min-w-0"
    >
      <FluidSlot
        key={`${instanceId}:${root.key}`}
        slotKey={`${instanceId}:${root.key}`}
        live={live}
      >
        {renderNode(root, onDispatch, 0, mdxMode, live)}
      </FluidSlot>
    </div>
  )
}

// ============================================================================
// Calm, Jargon-Free Error Fallback Card
// ============================================================================

const INTERNAL_JARGON_RE =
  /\b(quickjs(?:[-_]?ng)?|sucrase|sandbox(?:\s*trace)?|autoclosed|wasm|worker_threads|vnode|hookstates|emscripten|jscontext|javascriptcore|__vela\w*)\b/i

function describeErrorForUser(
  error: VelaUiError,
  t: TranslateFn,
): {
  title: string
  body: string
  badge: string
  tone: 'danger' | 'warning'
} {
  switch (error.code) {
    case 'timeout':
      return {
        title: t('artifacts.iui.error.pausedTitle'),
        body: t('artifacts.iui.error.timeoutBody'),
        badge: t('artifacts.iui.error.timeoutBadge'),
        tone: 'danger',
      }
    case 'memory_limit':
      return {
        title: t('artifacts.iui.error.pausedTitle'),
        body: t('artifacts.iui.error.memoryBody'),
        badge: t('artifacts.iui.error.memoryBadge'),
        tone: 'danger',
      }
    case 'security_error':
      return {
        title: t('artifacts.iui.error.securityTitle'),
        body: t('artifacts.iui.error.securityBody'),
        badge: t('artifacts.iui.error.securityBadge'),
        tone: 'warning',
      }
    case 'node_limit':
    case 'depth_limit':
      return {
        title: t('artifacts.iui.error.sizeTitle'),
        body: t('artifacts.iui.error.sizeBody'),
        badge: t('artifacts.iui.error.sizeBadge'),
        tone: 'warning',
      }
    case 'disabled':
      return {
        title: t('artifacts.iui.error.disabledTitle'),
        body: t('artifacts.iui.error.disabledBody'),
        badge: t('artifacts.iui.error.disabledBadge'),
        tone: 'warning',
      }
    default: {
      const cleanMessage =
        error.message.trim() && !INTERNAL_JARGON_RE.test(error.message)
          ? error.message.trim()
          : t('artifacts.iui.error.defaultBody')
      return {
        title: t('artifacts.iui.error.defaultTitle'),
        body: cleanMessage,
        badge: t('artifacts.iui.error.unavailableBadge'),
        tone: 'danger',
      }
    }
  }
}

export interface VelaUiErrorCardProps {
  error: VelaUiError
  onInspectCode?: () => void
  onFixInChat?: () => void
}

/**
 * Calm fallback card shown only after streaming settles when a block cannot render.
 * Never exposes internal engine or compiler jargon.
 */
export function VelaUiErrorCard({
  error,
  onInspectCode,
  onFixInChat,
}: VelaUiErrorCardProps) {
  const { t } = useI18n()
  const copy = describeErrorForUser(error, t)
  return (
    <section
      data-vela-ui-error="true"
      data-error-code={error.code}
      role="alert"
      className={cn(
        'flex min-w-0 flex-col gap-2 rounded-sidebar border px-[15px] py-[13px]',
        copy.tone === 'warning'
          ? 'border-[color-mix(in_oklab,var(--vela-running)_32%,transparent)] bg-[color-mix(in_oklab,var(--vela-running)_11%,transparent)]'
          : 'border-need-ring bg-need-soft',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[length:calc(var(--vela-chat-text-size)-0.5px)] font-semibold text-ink">
          {copy.title}
        </span>
        <span
          className={cn(
            'inline-flex items-center rounded-[var(--vela-radius-pill)] px-2 py-0.5 text-[11px] font-semibold',
            copy.tone === 'warning'
              ? 'bg-[color-mix(in_oklab,var(--vela-running)_14%,transparent)] text-[color-mix(in_oklab,var(--vela-running)_74%,var(--vela-ink))]'
              : 'bg-accent-soft text-accent-ink',
          )}
        >
          {copy.badge}
        </span>
      </div>
      <p className="m-0 text-[length:calc(var(--vela-chat-text-size)-1px)] leading-[1.5] text-muted select-text">
        {copy.body}
      </p>
      {onInspectCode || onFixInChat ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {onInspectCode ? (
            <Button variant="secondary" size="sm" onClick={onInspectCode}>
              {t('artifacts.iui.viewCode')}
            </Button>
          ) : null}
          {onFixInChat ? (
            <Button variant="primary" size="sm" onClick={onFixInChat}>
              {t('artifacts.error.fixInChat')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

// ============================================================================
// Style A (Calm Frameless) Default Surface Container
// ============================================================================

const TERMINAL_LIVE_ERROR_CODES = new Set<VelaUiError['code']>([
  'timeout',
  'memory_limit',
  'security_error',
  'node_limit',
  'depth_limit',
  'worker_crashed',
])

function hasRenderableTreeContent(tree: VelaUiTree | null): boolean {
  const root = tree?.root
  if (!root) return false
  if (root.type === 'Stack' && root.props.__mdxRoot === true) {
    return root.children.length > 0
  }
  return true
}

/**
 * Extracts only the leading Markdown prose before the first `<vela-js>` or JSX
 * block so switching from plain Markdown to MDX never blinks the opening paragraph
 * while the sandbox compiles its first frame (never leaking raw `<vela-js>` code).
 */
function extractPendingMdxProse(source: string | undefined): string {
  if (!source) return ''
  const { segments } = scanVelaMdx(source, { streaming: true })
  const parts: string[] = []
  for (const seg of segments) {
    if (seg.kind === 'static-markdown') {
      parts.push(seg.markdown)
    } else if (seg.kind === 'reactive-markdown') {
      const rendered = seg.parts
        .map((p) => (p.kind === 'text' ? p.value : '…'))
        .join('')
      if (rendered.trim()) parts.push(rendered)
    } else {
      break
    }
  }
  return parts.join('\n\n')
}

export interface VelaUiSurfaceProps {
  tree: VelaUiTree | null
  status: 'pending' | 'ready' | 'error' | 'disabled'
  error?: VelaUiError
  source?: string
  mode?: VelaUiCompileMode
  instanceId?: string
  live?: boolean
  /** `'frameless'` (Style A, default) blends naturally into chat prose. */
  shell?: 'frameless' | 'card'
  /** Optional quiet in-place micro feedback (e.g. `Copied`, `Sent`). */
  feedback?: string | null
  /** Preserved Markdown source-offset anchor for conversation scroll tracking. */
  dataSource?: string
  onDispatch: VelaUiDispatch
  onFixInChat?: () => void
}

/**
 * Complete inline Intelligent UI surface (Style A Frameless default) with hover-only
 * `UI | Code` toggle, calm preparing pill, fluid tree renderer, and jargon-free fallback.
 */
export function VelaUiSurface({
  tree,
  status,
  error,
  source,
  mode = 'fenced',
  instanceId,
  live = false,
  shell = 'frameless',
  feedback,
  dataSource,
  onDispatch,
  onFixInChat,
}: VelaUiSurfaceProps) {
  const { t } = useI18n()
  const [viewMode, setViewMode] = useState<'ui' | 'code'>('ui')
  const canInspectCode = typeof source === 'string' && source.length > 0
  const showCode = viewMode === 'code' && canInspectCode
  const hasContent = hasRenderableTreeContent(tree)
  const showTerminalError =
    status === 'error' &&
    (!live ||
      (!hasContent &&
        error !== undefined &&
        TERMINAL_LIVE_ERROR_CODES.has(error.code)))
  const codeLang = mode === 'mdx' ? 'mdx' : 'vela-ui'

  return (
    <div
      data-vela-ui-surface="true"
      data-vela-ui-mode={mode}
      data-shell={shell}
      data-view={showCode ? 'code' : 'ui'}
      data-source={dataSource}
      className="group/iui relative my-1 min-w-0 max-w-full"
    >
      {canInspectCode || feedback ? (
        <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1.5 select-none">
          {feedback ? (
            <span
              role="status"
              aria-live="polite"
              data-vela-ui-feedback="true"
              className="inline-flex h-[26px] items-center rounded-[var(--vela-radius-md)] border border-paper-edge bg-paper/95 px-2 text-[11px] font-medium text-ink shadow-tab"
            >
              {feedback}
            </span>
          ) : null}
          {canInspectCode ? (
            <div
              role="toolbar"
              aria-label={t('artifacts.iui.actionsAria')}
              className={cn(
                'pointer-events-auto inline-flex items-center gap-0.5 rounded-[var(--vela-radius-md)] border border-paper-edge bg-paper/95 p-0.5 shadow-tab',
                'opacity-0 transition-opacity duration-micro ease-standard group-hover/iui:opacity-100 group-focus-within/iui:opacity-100',
                showCode && 'opacity-100',
              )}
            >
              <button
                type="button"
                aria-pressed={!showCode}
                onClick={() => setViewMode('ui')}
                className={cn(
                  'h-[22px] rounded-[var(--vela-radius-sm)] border-0 px-2 text-[11px] leading-none font-medium cursor-default transition-colors duration-micro ease-standard',
                  !showCode
                    ? 'bg-nav-selected text-on-nav-selected'
                    : 'bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
                )}
              >
                {t('artifacts.iui.viewUi')}
              </button>
              <button
                type="button"
                aria-pressed={showCode}
                onClick={() => setViewMode('code')}
                className={cn(
                  'h-[22px] rounded-[var(--vela-radius-sm)] border-0 px-2 text-[11px] leading-none font-medium cursor-default transition-colors duration-micro ease-standard',
                  showCode
                    ? 'bg-nav-selected text-on-nav-selected'
                    : 'bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
                )}
              >
                {t('artifacts.mode.code')}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {showCode ? (
        <div className="overflow-hidden rounded-paper border border-hairline bg-code">
          <div className="border-b border-hairline bg-code-head px-3 py-1.5 font-mono text-[11px] text-muted select-none">
            {codeLang}
          </div>
          <pre className="m-0 overflow-x-auto px-3.5 py-3 font-mono text-[length:calc(var(--vela-chat-text-size)-1px)] leading-[1.55] whitespace-pre text-ink select-text cursor-text">
            <code data-language={codeLang}>{source}</code>
          </pre>
        </div>
      ) : (
        <div
          className={cn(
            'min-w-0',
            shell === 'card'
              ? 'rounded-sidebar border border-paper-edge bg-paper p-4 shadow-paper'
              : 'bg-transparent py-0.5',
          )}
        >
          {status === 'disabled' ? (
            <VelaUiErrorCard
              error={{ code: 'disabled', message: '' }}
              onInspectCode={
                canInspectCode ? () => setViewMode('code') : undefined
              }
            />
          ) : showTerminalError ? (
            <VelaUiErrorCard
              error={error ?? { code: 'runtime_error', message: '' }}
              onInspectCode={
                canInspectCode ? () => setViewMode('code') : undefined
              }
              onFixInChat={onFixInChat}
            />
          ) : !hasContent && (status === 'pending' || live) ? (
            (() => {
              const pendingProse =
                mode === 'mdx' ? extractPendingMdxProse(source) : ''
              if (!pendingProse) return <VelaUiPreparing />
              return (
                <div className="flex min-w-0 flex-col gap-[var(--vela-space-3)]">
                  <VelaMarkdown
                    props={{}}
                    nodeChildren={[pendingProse]}
                    mdxMode
                    streaming={live}
                  />
                  <VelaUiPreparing />
                </div>
              )
            })()
          ) : (
            <VelaUiTreeRenderer
              tree={tree}
              instanceId={instanceId}
              live={live}
              mode={mode}
              onDispatch={onDispatch}
            />
          )}
        </div>
      )}
    </div>
  )
}
