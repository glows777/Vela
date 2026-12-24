/**
 * Initial-state `VelaUiTree` plain-text extraction and ephemeral pool evaluator
 * for Desktop notification previews.
 *
 * Pure TypeScript with zero DOM, Node, or Electron imports.
 */

import type {
  VelaUiChild,
  VelaUiCompileMode,
  VelaUiNode,
  VelaUiTree,
} from './types.ts'

export type MdxPreviewRenderer = (
  source: string,
) => Promise<VelaUiTree | null | undefined>

type EphemeralMdxPool = {
  render(input: {
    instanceId: string
    scope: string
    source: string
    streaming: boolean
    mode?: VelaUiCompileMode
  }): Promise<{ status: string; tree: VelaUiTree | null }>
  disposeInstance(instanceId: string): Promise<boolean>
}

const NON_PREVIEW_WIDGET_TYPES = new Set<string>([
  'Button',
  'Slider',
  'Toggle',
  'Input',
  'Select',
  'Tabs',
  'Choice',
  'Svg',
  'G',
  'Rect',
  'Circle',
  'Line',
  'Path',
  'SvgText',
])

let ephemeralPreviewSeq = 0

/**
 * Evaluates full-message MDX once at initial state inside an ephemeral sandbox
 * instance and disposes the instance immediately (`leaks=0`).
 */
export function createPoolMdxPreviewRenderer(
  getPool: () => EphemeralMdxPool | undefined,
): MdxPreviewRenderer {
  return async (source: string) => {
    const pool = getPool()
    if (!pool) return null
    const instanceId = `__hud_preview_${++ephemeralPreviewSeq}`
    try {
      const result = await pool.render({
        instanceId,
        scope: '__hud_preview__',
        source,
        streaming: false,
        mode: 'mdx',
      })
      return result.status === 'ready' ? result.tree : null
    } catch {
      return null
    } finally {
      await pool.disposeInstance(instanceId).catch(() => {})
    }
  }
}

function collectDirectTextChildren(children: readonly VelaUiChild[]): string {
  const parts: string[] = []
  for (const child of children) {
    if (typeof child === 'string') parts.push(child)
  }
  return parts.join('')
}

/**
 * Extracts evaluated prose from an initial-state `VelaUiTree`:
 * 1. Prefers `<Markdown>` blocks (evaluated static + reactive `{expr}` prose).
 * 2. Falls back to display primitives (`Heading`, `Text`, `Card`, `Metric`, `Steps`, `Badge`)
 *    when a message renders pure JSX cards/metrics with no top-level Markdown paragraphs.
 */
export function extractEvaluatedVelaUiText(
  tree: VelaUiTree | null | undefined,
): string {
  if (!tree?.root) return ''
  const markdownBlocks: string[] = []
  const visitMarkdown = (node: VelaUiNode) => {
    if (node.type === 'Markdown') {
      const content =
        typeof node.props.content === 'string'
          ? node.props.content
          : collectDirectTextChildren(node.children)
      if (content.trim()) markdownBlocks.push(content)
      return
    }
    for (const child of node.children) {
      if (typeof child !== 'string') visitMarkdown(child)
    }
  }
  visitMarkdown(tree.root)
  if (markdownBlocks.length > 0) return markdownBlocks.join('\n\n')

  const displayChunks: string[] = []
  const pushChunk = (raw: unknown) => {
    if (typeof raw === 'string' && raw.trim()) displayChunks.push(raw.trim())
    else if (typeof raw === 'number' && Number.isFinite(raw)) {
      displayChunks.push(String(raw))
    }
  }
  const visitDisplay = (node: VelaUiNode) => {
    if (NON_PREVIEW_WIDGET_TYPES.has(node.type)) return
    if (
      node.type === 'Heading' ||
      node.type === 'Text' ||
      node.type === 'Badge'
    ) {
      pushChunk(
        typeof node.props.text === 'string'
          ? node.props.text
          : collectDirectTextChildren(node.children),
      )
      return
    }
    if (node.type === 'Card') {
      pushChunk(node.props.title)
      pushChunk(node.props.subtitle)
    } else if (node.type === 'Metric') {
      const label =
        typeof node.props.label === 'string' ? node.props.label.trim() : ''
      const val =
        typeof node.props.value === 'string' ||
        typeof node.props.value === 'number'
          ? String(node.props.value).trim()
          : ''
      if (label && val) displayChunks.push(`${label}: ${val}`)
      else pushChunk(val || label)
      return
    } else if (node.type === 'Steps' && Array.isArray(node.props.items)) {
      for (const item of node.props.items) {
        if (item && typeof item === 'object' && 'title' in item) {
          pushChunk((item as { title?: unknown }).title)
        }
      }
      return
    }
    for (const child of node.children) {
      if (typeof child !== 'string') visitDisplay(child)
    }
  }
  visitDisplay(tree.root)
  return displayChunks.join(' · ')
}
