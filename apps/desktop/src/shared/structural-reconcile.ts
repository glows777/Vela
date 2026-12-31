/**
 * Generic JSON structural equality and reference-preserving structural-sharing
 * primitives (`isEqualJson`, `reconcileValue`, `reconcileKeyedArray`,
 * `reconcileRecord`, `sameStringArray`, `hasOwnKeys`).
 *
 * Preserves exact `===` object identities on unchanged subtrees for
 * `React.memo` and `useSyncExternalStore`.
 */

const sameRef = (a: unknown, b: unknown): boolean =>
  a === b || (Number.isNaN(a) && Number.isNaN(b))

function startArrayCopy<T>(
  prev: readonly T[],
  index: number,
  targetLen: number,
  value: T,
): T[] {
  const out = prev.slice(0, index)
  out.length = targetLen
  out[index] = value
  return out
}

/** Fast shallow equality for string arrays without recursion or allocation. */
export function sameStringArray(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** True when `obj` has at least one own enumerable key. */
export function hasOwnKeys(obj: object | undefined | null): boolean {
  if (!obj) return false
  for (const _ in obj) return true
  return false
}

/** Deep structural equality for plain JSON-like values (`undefined` keys === omitted). */
export function isEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object'
  ) {
    return Number.isNaN(a) && Number.isNaN(b)
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i] && !isEqualJson(a[i], b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false

  const aRec = a as Record<string, unknown>
  const bRec = b as Record<string, unknown>
  let aDefined = 0
  for (const key in aRec) {
    const av = aRec[key]
    if (av === undefined) continue
    aDefined++
    const bv = bRec[key]
    if (av !== bv && !isEqualJson(av, bv)) return false
  }
  let bTotal = 0
  for (const _ in bRec) bTotal++
  if (bTotal === aDefined) return true
  if (bTotal < aDefined) return false
  let bDefined = 0
  for (const key in bRec) if (bRec[key] !== undefined) bDefined++
  return aDefined === bDefined
}

function copyPriorKeys(
  prev: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
  stopKey: string | null,
  skipUndefined: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k in next) {
    if (k === stopKey) break
    if (skipUndefined && next[k] === undefined) continue
    out[k] = Object.hasOwn(prev, k) ? prev[k] : next[k]
  }
  return out
}

function reconcilePlainRecord(
  prev: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
  recursive: boolean,
  omitEmpty: boolean,
): Record<string, unknown> | undefined {
  let changed = false
  let keepOut = false
  let nextCount = 0
  let out: Record<string, unknown> | null = null

  for (const key in next) {
    const nv = next[key]
    const pv = prev[key]
    if (recursive && nv === undefined) {
      if (pv !== undefined) changed = true
      continue
    }
    nextCount++
    const resolved =
      pv !== undefined
        ? pv === nv
          ? pv
          : recursive
            ? reconcileValue(pv, nv)
            : isEqualJson(pv, nv)
              ? pv
              : nv
        : nv
    if (resolved !== pv && !(Number.isNaN(resolved) && Number.isNaN(pv))) {
      changed = true
    } else if (pv === undefined && !Object.hasOwn(prev, key)) {
      changed = true
    }
    if (resolved !== nv && !(Number.isNaN(resolved) && Number.isNaN(nv))) {
      keepOut = true
    }
    if (out !== null) out[key] = resolved
    else if (changed) {
      out = copyPriorKeys(prev, next, key, recursive)
      out[key] = resolved
    }
  }
  if (omitEmpty && nextCount === 0) return undefined
  let prevCount = 0
  for (const key in prev) if (!recursive || prev[key] !== undefined) prevCount++
  if (!changed && prevCount === nextCount)
    return prev as Record<string, unknown>
  if (!keepOut) return next as Record<string, unknown>
  return out ?? copyPriorKeys(prev, next, null, recursive)
}

/** Recursively reconciles two JSON-like values, reusing every unchanged subtree ref. */
export function reconcileValue<T>(prev: T, next: T): T {
  if (sameRef(prev, next)) return prev
  if (
    prev === null ||
    next === null ||
    typeof prev !== 'object' ||
    typeof next !== 'object'
  ) {
    return next
  }
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next
    const prevLen = prev.length
    const nextLen = next.length
    if (prevLen === 0 && nextLen === 0) return prev
    if (prevLen === 0 || nextLen === 0) return next
    let out: unknown[] | null = null
    let keepOut = false
    for (let i = 0; i < nextLen; i++) {
      const nextEl = next[i]
      const resolved = i < prevLen ? reconcileValue(prev[i], nextEl) : nextEl
      if (!sameRef(resolved, nextEl)) keepOut = true
      if (out !== null) out[i] = resolved
      else if (i >= prevLen || !sameRef(prev[i], resolved)) {
        out = startArrayCopy(prev, i, nextLen, resolved)
      }
    }
    return (
      out === null
        ? prevLen === nextLen
          ? prev
          : prev.slice(0, nextLen)
        : keepOut
          ? out
          : next
    ) as T
  }
  if (Array.isArray(prev)) return next
  return reconcilePlainRecord(
    prev as Record<string, unknown>,
    next as Record<string, unknown>,
    true,
    false,
  ) as T
}

/** Reconciles two arrays keyed by `keyOf`, preserving `prev` refs for unchanged entries. */
export function reconcileKeyedArray<T, TCtx = undefined>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
  reconcileItem?: (prevItem: T | undefined, nextItem: T, ctx: TCtx) => T,
  ctx?: TCtx,
): T[] {
  if (prev === next) return prev as T[]
  const prevLen = prev.length
  const nextLen = next.length
  if (prevLen === 0 && nextLen === 0) return prev as T[]
  if (nextLen === 0 || (prevLen === 0 && !reconcileItem)) return next as T[]

  let prevByKey: Map<string, T> | undefined
  let out: T[] | null = null
  let keepOut = false

  for (let i = 0; i < nextLen; i++) {
    const candidate = next[i]!
    const key = keyOf(candidate)
    let prevItem: T | undefined
    if (prevByKey === undefined && i < prevLen && keyOf(prev[i]!) === key) {
      prevItem = prev[i]!
    } else if (prevLen > 0) {
      if (prevByKey === undefined) {
        prevByKey = new Map<string, T>()
        for (let j = 0; j < prevLen; j++)
          prevByKey.set(keyOf(prev[j]!), prev[j]!)
      }
      prevItem = prevByKey.get(key)
    }

    const resolved = reconcileItem
      ? reconcileItem(prevItem, candidate, ctx as TCtx)
      : prevItem !== undefined && isEqualJson(prevItem, candidate)
        ? prevItem
        : candidate

    if (resolved !== candidate) keepOut = true
    if (out !== null) out[i] = resolved
    else if (i >= prevLen || prev[i] !== resolved) {
      out = startArrayCopy(prev, i, nextLen, resolved)
    }
  }
  return out === null
    ? prevLen === nextLen
      ? (prev as T[])
      : (prev.slice(0, nextLen) as T[])
    : keepOut
      ? out
      : (next as T[])
}

/** Reconciles two string-keyed records, reusing every structurally unchanged value ref. */
export function reconcileRecord<T>(
  prev: Readonly<Record<string, T>> | undefined,
  next: Readonly<Record<string, T>> | undefined,
  omitEmpty = false,
): Record<string, T> | undefined {
  if (prev === next) {
    return omitEmpty && prev && !hasOwnKeys(prev)
      ? undefined
      : (prev as Record<string, T> | undefined)
  }
  if (!next) return undefined
  if (!prev) {
    return omitEmpty && !hasOwnKeys(next)
      ? undefined
      : (next as Record<string, T>)
  }
  return reconcilePlainRecord(prev, next, false, omitEmpty) as
    | Record<string, T>
    | undefined
}
