/**
 * Bounded IPC-safe tool input clipper preserving object shape and metadata keys.
 * Electron-free helper extracted so `vela-message-helpers.ts` stays concise.
 */

const TOOL_INPUT_LEAF_MAX = 12_000
const TOOL_INPUT_TOTAL_MAX = 24_000
const TOOL_INPUT_MAX_DEPTH = 64
const TRUNCATION_SUFFIX = '\n…(truncated)'
const TRUNCATION_SUFFIX_JSON_LEN = JSON.stringify(TRUNCATION_SUFFIX).length
const TOOL_INPUT_META_KEYS = new Set([
  'path',
  'file_path',
  'command',
  'pattern',
  'query',
  'url',
  'id',
])
const TOOL_INPUT_STRUCTURAL_KEYS = new Set([
  'old_string',
  'new_string',
  'oldText',
  'newText',
  'edits',
  'todos',
  'items',
])

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return ''
  if (text.length <= maxUnits) return text
  const code = text.charCodeAt(maxUnits - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? maxUnits - 1 : maxUnits
  return text.slice(0, end)
}

function minSerializedCost(value: unknown): number {
  if (value === null || value === true) return 4
  if (value === false) return 5
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value).length : 4
  }
  return 2
}

function fitsToolInput(
  value: unknown,
  budget: { remaining: number },
  ancestors: Set<object>,
  depth = 0,
): boolean {
  if (value === undefined) return true
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    budget.remaining -= minSerializedCost(value)
    return budget.remaining >= 0
  }
  if (typeof value === 'string') {
    if (value.length > TOOL_INPUT_LEAF_MAX) return false
    if (value.length + 2 > budget.remaining) return false
    budget.remaining -= JSON.stringify(value).length
    return budget.remaining >= 0
  }
  if (
    typeof value !== 'object' ||
    ancestors.has(value) ||
    depth >= TOOL_INPUT_MAX_DEPTH
  ) {
    return false
  }
  ancestors.add(value)
  try {
    budget.remaining -= 2
    if (budget.remaining < 0) return false
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (i > 0) budget.remaining -= 1
        if (budget.remaining < 0) return false
        const item = value[i]
        if (
          !fitsToolInput(
            item === undefined ? null : item,
            budget,
            ancestors,
            depth + 1,
          )
        )
          return false
      }
      return true
    }
    let first = true
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      if (!first) budget.remaining -= 1
      first = false
      budget.remaining -= JSON.stringify(key).length + 1
      if (budget.remaining < 0) return false
      if (!fitsToolInput(entry, budget, ancestors, depth + 1)) return false
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

function clipStringLeaf(text: string, maxSerialized: number): string {
  if (maxSerialized <= 2) return ''
  if (text.length <= TOOL_INPUT_LEAF_MAX && text.length + 2 <= maxSerialized) {
    if (JSON.stringify(text).length <= maxSerialized) return text
  }
  if (maxSerialized <= TRUNCATION_SUFFIX_JSON_LEN) {
    const label = '…(truncated)'
    let allowed = Math.min(label.length, Math.max(0, maxSerialized - 2))
    let short = sliceUtf16Safe(label, allowed)
    while (short.length > 0 && JSON.stringify(short).length > maxSerialized) {
      allowed -= 1
      short = sliceUtf16Safe(label, allowed)
    }
    return short
  }
  let allowed = Math.min(
    TOOL_INPUT_LEAF_MAX,
    maxSerialized - TRUNCATION_SUFFIX_JSON_LEN,
  )
  let clipped = sliceUtf16Safe(text, allowed)
  while (
    clipped.length > 0 &&
    JSON.stringify(`${clipped}${TRUNCATION_SUFFIX}`).length > maxSerialized
  ) {
    allowed = Math.floor((allowed * 3) / 4)
    clipped = sliceUtf16Safe(text, allowed)
  }
  return `${clipped}${TRUNCATION_SUFFIX}`
}

function toolInputKeyPriority(key: string, value: unknown): number {
  if (TOOL_INPUT_META_KEYS.has(key)) return 0
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    (typeof value === 'string' && value.length <= 64)
  ) {
    return 1
  }
  if (TOOL_INPUT_STRUCTURAL_KEYS.has(key)) return 2
  return 3
}

function clipToolInputNode(
  value: unknown,
  budget: { remaining: number },
  ancestors: Set<object>,
  depth: number,
  maxForNode?: number,
): unknown {
  const cap =
    maxForNode === undefined
      ? budget.remaining
      : Math.min(budget.remaining, maxForNode)
  if (value === undefined) return undefined
  if (value === null || typeof value === 'boolean') {
    budget.remaining -= minSerializedCost(value)
    return value
  }
  if (typeof value === 'number') {
    const encoded = Number.isFinite(value) ? value : null
    budget.remaining -= minSerializedCost(encoded)
    return encoded
  }
  if (typeof value === 'string' || typeof value !== 'object') {
    const raw = typeof value === 'string' ? value : String(value)
    const out = clipStringLeaf(raw, Math.max(2, cap))
    budget.remaining -= JSON.stringify(out).length
    return out
  }
  if (ancestors.has(value)) {
    const out = clipStringLeaf('[circular]', Math.max(2, cap))
    budget.remaining -= JSON.stringify(out).length
    return out
  }
  if (depth >= TOOL_INPUT_MAX_DEPTH) {
    const out = clipStringLeaf('[max depth]', Math.max(2, cap))
    budget.remaining -= JSON.stringify(out).length
    return out
  }
  ancestors.add(value)
  try {
    const nodeLimit =
      maxForNode === undefined ? Infinity : Math.max(0, maxForNode - 2)
    budget.remaining -= 2
    const startRemaining = budget.remaining
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        const item = value[i] === undefined ? null : value[i]
        const sep = out.length > 0 ? 1 : 0
        const avail =
          Math.min(
            budget.remaining,
            nodeLimit - (startRemaining - budget.remaining),
          ) - sep
        if (avail < minSerializedCost(item)) break
        budget.remaining -= sep
        const share = Math.max(
          minSerializedCost(item),
          Math.floor(avail / Math.max(1, value.length - i)),
        )
        out.push(clipToolInputNode(item, budget, ancestors, depth + 1, share))
      }
      return out
    }
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(
        ([ka, va], [kb, vb]) =>
          toolInputKeyPriority(ka, va) - toolInputKeyPriority(kb, vb),
      )
    const out: Record<string, unknown> = {}
    let first = true
    for (let i = 0; i < entries.length; i++) {
      const [key, entry] = entries[i]!
      const sep = first ? 0 : 1
      const keyCost = JSON.stringify(key).length + 1
      const avail =
        Math.min(
          budget.remaining,
          nodeLimit - (startRemaining - budget.remaining),
        ) - sep
      const minVal = minSerializedCost(entry)
      if (avail < keyCost + minVal) continue
      const valAvail = avail - keyCost
      const tier = toolInputKeyPriority(key, entry)
      let sameTier = 1
      if (tier === 0 || tier >= 2) {
        for (let j = i + 1; j < entries.length; j++) {
          if (toolInputKeyPriority(entries[j]![0], entries[j]![1]) === tier) {
            sameTier += 1
          }
        }
      }
      const share =
        sameTier > 1
          ? Math.max(minVal, Math.floor(valAvail / sameTier))
          : valAvail
      budget.remaining -= sep + keyCost
      first = false
      Object.defineProperty(out, key, {
        value: clipToolInputNode(entry, budget, ancestors, depth + 1, share),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

/** Bounds a projected `tool.input` for IPC while preserving object shape and metadata keys. */
export function clipToolInput(input: unknown): unknown {
  if (
    input === undefined ||
    input === null ||
    typeof input === 'boolean' ||
    typeof input === 'number'
  ) {
    return input
  }
  if (typeof input === 'string') {
    if (
      input.length <= TOOL_INPUT_LEAF_MAX &&
      JSON.stringify(input).length <= TOOL_INPUT_TOTAL_MAX
    ) {
      return input
    }
    return clipStringLeaf(input, TOOL_INPUT_TOTAL_MAX)
  }
  if (
    fitsToolInput(input, { remaining: TOOL_INPUT_TOTAL_MAX }, new Set<object>())
  ) {
    return input
  }
  return clipToolInputNode(
    input,
    { remaining: TOOL_INPUT_TOTAL_MAX },
    new Set<object>(),
    0,
  )
}
