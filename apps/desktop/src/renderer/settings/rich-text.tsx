import { Fragment, type ReactNode } from 'react'

/** Creates a collision-free inline token placeholder for `renderRichText`. */
export const richToken = (name: string): string => `\uE000${name}\uE001`

const RICH_TOKEN_RE = /\uE000([a-zA-Z0-9_]+)\uE001/g

/**
 * Replaces `richToken(name)` sentinels produced by `t(key, params)` with React nodes,
 * keeping full-sentence translations intact across locales with differing word order.
 */
export function renderRichText(
  text: string,
  slots: Readonly<Record<string, ReactNode>>,
): ReactNode {
  const nodes: ReactNode[] = []
  let lastIndex = 0
  RICH_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(RICH_TOKEN_RE)) {
    const start = match.index ?? 0
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start))
    }
    const name = match[1]!
    nodes.push(
      Object.hasOwn(slots, name) ? (
        <Fragment key={`${name}@${start}`}>{slots[name]}</Fragment>
      ) : (
        match[0]
      ),
    )
    lastIndex = start + match[0].length
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}
