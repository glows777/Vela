/**
 * Pure detection, fuzzy ranking, and textarea replacement helpers for inline
 * `@` workspace file mentions and `$` Codex skill completions.
 */

export type MentionSigil = '@' | '$'

export type MentionTrigger = {
  sigil: MentionSigil
  /** Inclusive UTF-16 offset of the sigil character in the draft. */
  start: number
  /** Exclusive UTF-16 offset of the active token (matches caret). */
  end: number
  query: string
}

export type ComposerSkillItem = {
  name: string
  description: string
}

export type MentionOption =
  | {
      kind: 'file'
      value: string
      name: string
      dir: string
    }
  | {
      kind: 'skill'
      value: string
      description: string
    }

const MAX_MENTION_RESULTS = 40
const TRIGGER_RE = /(?:^|\s)([@$])([^\s@$]*)$/

/**
 * Detects an active `@` or `$` token immediately before `caret` when preceded
 * by start-of-input or whitespace, scoped to the enabled sigils.
 */
export function detectActiveMention(
  text: string,
  caret: number,
  enabled: { file: boolean; skill: boolean },
): MentionTrigger | null {
  if (!enabled.file && !enabled.skill) return null
  if (caret < 1 || caret > text.length) return null
  const before = text.slice(0, caret)
  const match = TRIGGER_RE.exec(before)
  if (!match) return null
  const sigil = match[1] as MentionSigil
  if (sigil === '@' && !enabled.file) return null
  if (sigil === '$' && !enabled.skill) return null
  const query = match[2] ?? ''
  const start = caret - query.length - 1
  return { sigil, start, end: caret, query }
}

/**
 * Replaces the active `@query` / `$query` token with `@<value> ` / `$<value> `,
 * avoiding a double space when the following character is already a space.
 */
export function applyMentionReplacement(
  text: string,
  trigger: MentionTrigger,
  value: string,
): { text: string; caret: number } {
  const head = text.slice(0, trigger.start)
  const tail = text.slice(trigger.end)
  const token = `${trigger.sigil}${value}`
  const alreadyHasSpace = tail.startsWith(' ')
  const inserted = alreadyHasSpace ? token : `${token} `
  return {
    text: `${head}${inserted}${tail}`,
    caret: head.length + token.length + 1,
  }
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true
  const prev = text[index - 1]!
  return prev === '/' || prev === '-' || prev === '_' || prev === '.'
}

/**
 * Computes a fuzzy match score for `query` against `candidate` (higher is better),
 * or `null` when not all characters appear in order.
 */
function fuzzyScoreMention(candidate: string, query: string): number | null {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const target = candidate.toLowerCase()
  const slash = target.lastIndexOf('/')
  const baseStart = slash + 1
  const base = target.slice(baseStart)

  if (base === q || target === q) return 10_000 - target.length
  if (base.startsWith(q)) return 8_000 - base.length - target.length * 0.05
  if (target.startsWith(q)) return 7_000 - target.length

  const baseIdx = base.indexOf(q)
  if (baseIdx >= 0) {
    return (
      6_000 -
      baseIdx * 4 -
      base.length -
      target.length * 0.05 +
      (isWordBoundary(base, baseIdx) ? 200 : 0)
    )
  }

  const fullIdx = target.indexOf(q)
  if (fullIdx >= 0) {
    return (
      4_500 -
      fullIdx * 2 -
      target.length * 0.25 +
      (isWordBoundary(target, fullIdx) ? 150 : 0)
    )
  }

  // Ordered subsequence match with boundary and adjacency bonuses.
  let qi = 0
  let firstMatch = -1
  let prevMatch = -1
  let score = 2_000
  for (let i = 0; i < target.length && qi < q.length; i++) {
    if (target[i] !== q[qi]) continue
    if (firstMatch < 0) firstMatch = i
    if (prevMatch >= 0 && i === prevMatch + 1) score += 25
    if (isWordBoundary(target, i)) score += 30
    if (i >= baseStart) score += 15
    prevMatch = i
    qi++
  }
  if (qi < q.length) return null
  const span = prevMatch - firstMatch + 1
  return score - span * 2 - target.length * 0.25
}

/** Fuzzy-filters and ranks workspace relative file paths for `@` mentions. */
export function filterMentionFiles(
  paths: readonly string[],
  query: string,
  limit = MAX_MENTION_RESULTS,
): MentionOption[] {
  const q = query.trim()
  const scored: Array<{ path: string; score: number }> = []
  for (const relPath of paths) {
    if (!relPath) continue
    const score = q ? fuzzyScoreMention(relPath, q) : 0
    if (score === null) continue
    scored.push({ path: relPath, score })
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (!q) {
      const aDepth = a.path.split('/').length
      const bDepth = b.path.split('/').length
      if (aDepth !== bDepth) return aDepth - bDepth
    }
    return a.path.localeCompare(b.path)
  })
  return scored.slice(0, limit).map(({ path: relPath }) => {
    const slash = relPath.lastIndexOf('/')
    return {
      kind: 'file',
      value: relPath,
      name: slash >= 0 ? relPath.slice(slash + 1) : relPath,
      dir: slash >= 0 ? relPath.slice(0, slash) : '',
    }
  })
}

/** Fuzzy-filters and ranks Codex skills for `$` completions. */
export function filterMentionSkills(
  skills: readonly ComposerSkillItem[],
  query: string,
  limit = MAX_MENTION_RESULTS,
): MentionOption[] {
  const q = query.trim()
  const scored: Array<{ skill: ComposerSkillItem; score: number }> = []
  for (const skill of skills) {
    if (!skill.name) continue
    const nameScore = q ? fuzzyScoreMention(skill.name, q) : 0
    const descMatch =
      nameScore === null &&
      q &&
      skill.description.toLowerCase().includes(q.toLowerCase())
    if (nameScore === null && !descMatch) continue
    scored.push({
      skill,
      score: nameScore !== null ? nameScore : 500,
    })
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.skill.name.localeCompare(b.skill.name)
  })
  return scored.slice(0, limit).map(({ skill }) => ({
    kind: 'skill',
    value: skill.name,
    description: skill.description,
  }))
}
