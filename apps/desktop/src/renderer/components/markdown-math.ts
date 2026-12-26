/**
 * Currency-safe inline math shielding and single-line percent resilience for
 * offline MIT KaTeX rendering (`remark-math` + `rehype-katex`).
 */

import type rehypeKatex from 'rehype-katex'
import {
  escapeSingleLineMathPercent,
  shieldNonMathDollars,
} from '../../shared/display-projection/math-currency.ts'

export { escapeSingleLineMathPercent, shieldNonMathDollars }

type RehypeKatexOptions = NonNullable<Parameters<typeof rehypeKatex>[0]>

/**
 * KaTeX rendering options for `rehype-katex`.
 * Sets `strict: false` and `throwOnError: false` so malformed or non-ASCII TeX
 * degrades cleanly in Vela's accent ink without crashing rendering.
 */
export const KATEX_OPTIONS = {
  strict: false,
  throwOnError: false,
  errorColor: 'var(--vela-accent-ink)',
} as RehypeKatexOptions

interface MdastNode {
  type: string
  value?: string
  url?: string
  alt?: string | null
  title?: string | null
  meta?: string | null
  children?: MdastNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
  data?: {
    hName?: string
    hProperties?: Record<string, unknown>
    hChildren?: Array<{
      type: string
      tagName?: string
      properties?: Record<string, unknown>
      value?: string
      children?: Array<{ type: string; value?: string }>
    }>
  }
}

function updateMathNodeValue(node: MdastNode, nextValue: string): void {
  node.value = nextValue
  const hChildren = node.data?.hChildren
  if (!hChildren || hChildren.length === 0) return
  if (node.type === 'math') {
    const code = hChildren[0]
    if (code?.type === 'element' && code.tagName === 'code') {
      code.children = [{ type: 'text', value: nextValue }]
    }
  } else if (node.type === 'inlineMath') {
    node.data!.hChildren = [{ type: 'text', value: nextValue }]
  }
}

function isStandaloneDoubleDollarMath(
  node: MdastNode,
  sourceText: string,
): boolean {
  if (node.type !== 'inlineMath') return false
  const start = node.position?.start?.offset
  const end = node.position?.end?.offset
  if (start === undefined || end === undefined || end - start < 5) return false
  const raw = sourceText.slice(start, end)
  return raw.startsWith('$$') && raw.endsWith('$$')
}

/**
 * Remark plugin that restores shielded non-math currency `$` sentinels, escapes
 * unescaped `%` in single-line formulas, and promotes standalone single-line
 * `$$...$$` paragraphs to KaTeX display math blocks.
 */
export function createRemarkMathResilience(
  sentinel: string | null,
  sourceText: string,
) {
  return () => (tree: MdastNode) => {
    const restore = (value: string) =>
      sentinel && value.includes(sentinel)
        ? value.replaceAll(sentinel, '$')
        : value

    const visit = (node: MdastNode) => {
      if (node.type === 'math' || node.type === 'inlineMath') {
        const raw = restore(node.value ?? '')
        const escaped = escapeSingleLineMathPercent(raw)
        if (escaped !== node.value) {
          updateMathNodeValue(node, escaped)
        }
        return
      }

      if (typeof node.value === 'string' && sentinel) {
        node.value = restore(node.value)
      }
      if (typeof node.url === 'string' && sentinel) {
        node.url = restore(node.url)
      }
      if (typeof node.alt === 'string' && sentinel) {
        node.alt = restore(node.alt)
      }
      if (typeof node.title === 'string' && sentinel) {
        node.title = restore(node.title)
      }
      if (typeof node.meta === 'string' && sentinel) {
        node.meta = restore(node.meta)
      }

      if (!node.children) return
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i]!
        if (
          child.type === 'paragraph' &&
          child.children?.length === 1 &&
          isStandaloneDoubleDollarMath(child.children[0]!, sourceText)
        ) {
          const mathChild = child.children[0]!
          const value = escapeSingleLineMathPercent(
            restore(mathChild.value ?? ''),
          )
          node.children[i] = {
            type: 'math',
            value,
            position: child.position,
            data: {
              hName: 'pre',
              hChildren: [
                {
                  type: 'element',
                  tagName: 'code',
                  properties: {
                    className: ['language-math', 'math-display'],
                  },
                  children: [{ type: 'text', value }],
                },
              ],
            },
          }
          continue
        }
        visit(child)
      }
    }

    visit(tree)
  }
}
