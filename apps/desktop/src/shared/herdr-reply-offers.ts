/**
 * Pure zero-LLM fallback parser for explicit agent offers and choice prompts
 * (Chinese & English), plus Claude dim-suggestion merging for ReplyChips.
 *
 * Strictly free of Node, Electron, Bun, and Zod imports so main, renderer,
 * and unit tests share one implementation.
 */

export const MAX_REPLY_CHIPS = 3
export const MAX_REPLY_CHIP_CHARS = 48

const FENCED_CODE_RE = /```[\s\S]*?```/g
const INLINE_CODE_RE = /`([^`\n]*)`/g
const MD_LINK_RE = /\[([^\]\n]*)\]\([^)\n]*\)/g
const MD_STRONG_RE = /\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~/g
const MD_EM_RE = /(^|[^\w*])\*([^\s*][^*\n]*?)\*/g
const SENTENCE_LEAD_RE = /^[-*•>\s]+|^\d+[.)、]\s*/
const MULTI_SPACE_RE = /\s+/g
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/g
const LATIN_WORD_RE = /[A-Za-z]{2,}/g

/** Tail window inspected so earlier analysis prose never spawns stale chips. */
const TAIL_SCAN_CHARS = 1_600
const MAX_REGEX_OFFER_CHARS = 64

/** Strips Markdown syntax and fenced code blocks into clean sendable plain text. */
export function stripReplyMarkup(text: string): string {
  return text
    .replace(FENCED_CODE_RE, '\n')
    .replace(INLINE_CODE_RE, '$1')
    .replace(MD_LINK_RE, '$1')
    .replace(MD_STRONG_RE, '$1$2$3')
    .replace(MD_EM_RE, '$1$2')
}

/** Detects whether an assistant turn is predominantly Chinese or English. */
export function detectTurnLanguage(text: string): 'zh' | 'en' {
  const cleaned = stripReplyMarkup(text)
  const cjk = cleaned.match(CJK_RE)?.length ?? 0
  if (cjk >= 4) return 'zh'
  const latin = cleaned.match(LATIN_WORD_RE)?.length ?? 0
  return cjk > 0 && cjk >= latin ? 'zh' : 'en'
}

/**
 * Merges Claude's live dim suggestion (#1 when present) with up to 3 unique
 * quick-reply chips total, stripping markup and deduplicating case-insensitively.
 */
export function mergeReplyChips(
  claudeSuggestion: string | null | undefined,
  replies: readonly string[] | null | undefined,
  limit = MAX_REPLY_CHIPS,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | null | undefined) => {
    if (!raw || out.length >= limit) return
    const cleaned = stripReplyMarkup(raw).replace(MULTI_SPACE_RE, ' ').trim()
    if (!cleaned) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(cleaned)
  }
  push(claudeSuggestion)
  for (const item of replies ?? []) push(item)
  return out
}

function splitSentences(text: string): string[] {
  const out: string[] = []
  let cur = ''
  const flush = () => {
    const trimmed = cur.trim().replace(SENTENCE_LEAD_RE, '').trim()
    if (trimmed) out.push(trimmed)
    cur = ''
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (
      ch === '\n' ||
      ch === '。' ||
      ch === '！' ||
      ch === '？' ||
      ch === '?' ||
      ch === '!'
    ) {
      if (ch === '？' || ch === '?') cur += '?'
      flush()
    } else if (
      ch === '.' &&
      (cur.length === 0 || !/\d/.test(cur[cur.length - 1]!))
    ) {
      flush()
    } else {
      cur += ch
    }
  }
  flush()
  return out
}

function clampCompleteClause(
  text: string,
  maxChars: number,
  zh: boolean,
): string | null {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  // Try cutting at a natural clause separator so clicked chips stay grammatically complete.
  const separators = zh ? ['，', '、', ',', '：', ':'] : [', ', ' — ', ' - ']
  for (const sep of separators) {
    const idx = text.indexOf(sep)
    if (idx > 0) {
      const head = text.slice(0, idx).trim()
      const headLen = Array.from(head).length
      if (headLen >= (zh ? 2 : 4) && headLen <= maxChars) return head
    }
  }
  return chars.length <= MAX_REGEX_OFFER_CHARS ? text : null
}

function tidyOffer(raw: string, zh: boolean): string | null {
  const trimmed = raw
    .replace(MULTI_SPACE_RE, ' ')
    .replace(/^[\s，,：:；;、]+|[\s，,：:；;、]+$/g, '')
  const chars = Array.from(trimmed)
  const minLen = zh ? 2 : 4
  if (chars.length < minLen || chars.length > 120) return null
  const clamped = clampCompleteClause(trimmed, MAX_REPLY_CHIP_CHARS, zh)
  if (!clamped) return null
  if (!zh) {
    return clamped[0]!.toUpperCase() + clamped.slice(1)
  }
  return clamped
}

// Chinese explicit offer/question triggers (longest first).
const ZH_TRIGGERS = [
  '需要的话我可以',
  '如果需要我可以',
  '是否需要我',
  '是否要我',
  '我也可以',
  '我还可以',
  '我可以再',
  '要不要我',
  '需要我',
  '我可以',
  '要我',
  '要不要',
  '是否',
] as const

const ZH_ASK_ONLY = new Set<string>([
  '是否需要我',
  '是否要我',
  '要不要我',
  '需要我',
  '要我',
  '要不要',
  '是否',
])

const ZH_AFTER_CLAUSE = [
  '的话',
  '愿意',
  '如果',
  '要是',
  '另外',
  '然后',
  '接下来',
  '下一步',
  '此外',
  '或者',
  '所以',
  '现在',
  '之后',
  '你',
] as const

const ZH_LEAD_FILLERS = [
  '再帮你',
  '帮你',
  '顺手',
  '顺便',
  '再',
  '直接',
  '接着',
] as const

const ZH_NON_OFFERS = [
  '确认',
  '肯定',
  '保证',
  '看到',
  '看出',
  '想到',
  '推测',
  '判断',
  '说明',
  '告诉你',
  '理解',
  '说',
  '确定',
  '知道',
  '紧',
  '有效',
  '存在',
  '正常',
  '支持',
  '需要',
] as const

const ZH_TAIL_PARTICLE_RE = /(?:吗|么|呢|吧|嘛)?\??$/
const ZH_TAIL_ASK_RE =
  /[，,]\s*(?:你看|你觉得|要不要|如何|怎么样|可以吗|好吗).*$/
const ZH_SHORT_ACTION_Q_RE =
  /^(?:那|现在|接下来)?(?:要)?(继续|提交|推送|合并|发版|运行测试|跑测试|修复|处理|应用|执行|创建\s*PR)(?:吗|么)?\?$/

function isZhClauseStart(before: string): boolean {
  if (!before) return true
  const last = before[before.length - 1]!
  if ('，,：:；;、（( '.includes(last)) return true
  return ZH_AFTER_CLAUSE.some((suffix) => before.endsWith(suffix))
}

function extractZhOffer(sentence: string): {
  offer: string | null
  matchedOpener: boolean
} {
  const shortMatch = ZH_SHORT_ACTION_Q_RE.exec(sentence)
  if (shortMatch?.[1]) {
    return {
      offer: tidyOffer(shortMatch[1], true),
      matchedOpener: true,
    }
  }
  const asks = sentence.endsWith('?')
  for (let i = 0; i < sentence.length; i++) {
    for (const trigger of ZH_TRIGGERS) {
      if (!sentence.startsWith(trigger, i)) continue
      if (!isZhClauseStart(sentence.slice(0, i))) continue
      let rest = sentence.slice(i + trigger.length)
      if (rest.startsWith('们')) continue
      if (ZH_ASK_ONLY.has(trigger) && !asks) continue
      // "是否需要..." without "我" in a statement or generic diagnostic question is skipped.
      if (trigger === '是否' && !rest) continue
      for (const lead of ZH_LEAD_FILLERS) {
        if (
          rest.startsWith(lead) &&
          Array.from(rest).length > Array.from(lead).length + 3
        ) {
          rest = rest.slice(lead.length)
          break
        }
      }
      if (ZH_NON_OFFERS.some((prefix) => rest.startsWith(prefix))) {
        return { offer: null, matchedOpener: true }
      }
      rest = rest
        .replace(ZH_TAIL_PARTICLE_RE, '')
        .replace(ZH_TAIL_ASK_RE, '')
        .trim()
      return { offer: tidyOffer(rest, true), matchedOpener: true }
    }
  }
  return { offer: null, matchedOpener: false }
}

const EN_TRIGGERS = [
  'would you like me to ',
  'do you want me to ',
  "let me know if you'd like me to ",
  'let me know if you want me to ',
  "if you'd like, i can ",
  'if you want, i can ',
  'if you like, i can ',
  'would you like to ',
  'want me to ',
  'should i ',
  'shall i ',
  'i can also ',
  'i could also ',
  'i can ',
  'i could ',
] as const

const EN_CLAUSE_ONLY = new Set<string>([
  'i can also ',
  'i could also ',
  'i can ',
  'i could ',
])

const EN_NON_OFFERS = [
  'confirm',
  'see ',
  'tell ',
  'say ',
  'understand',
  'not ',
  'only ',
  'think',
  'imagine',
  'guess',
  'also see',
  'verify',
  'guarantee',
] as const

const EN_TAIL_Q_RE = /\s*\??$/
const EN_TAIL_PAD_RE =
  /\s+(?:if you (?:like|want|'d like)|too|as well|next|for you|instead)\s*$/i
const EN_TAIL_LET_RE = /\s*[,—–-]\s*(?:just )?let me know.*$/i

function extractEnOffer(sentence: string): string | null {
  const normalized = sentence.replaceAll('’', "'")
  const lower = normalized.toLowerCase()
  for (const trigger of EN_TRIGGERS) {
    let from = 0
    while (true) {
      const idx = lower.indexOf(trigger, from)
      if (idx < 0) break
      from = idx + 1
      const before = lower.slice(0, idx).trimEnd()
      if (idx > 0) {
        const prevChar = lower[idx - 1]!
        if (EN_CLAUSE_ONLY.has(trigger)) {
          const prevNonWs = before[before.length - 1] ?? ''
          if (before !== '' && !',;:(—–'.includes(prevNonWs)) continue
        } else if (prevChar !== ' ' && prevChar !== ',' && prevChar !== '(') {
          continue
        }
      }
      let rest = normalized.slice(idx + trigger.length)
      const restLower = rest.toLowerCase()
      if (EN_NON_OFFERS.some((prefix) => restLower.startsWith(prefix))) {
        return null
      }
      rest = rest
        .replace(EN_TAIL_Q_RE, '')
        .replace(EN_TAIL_PAD_RE, '')
        .replace(EN_TAIL_LET_RE, '')
        .trim()
      return tidyOffer(rest, false)
    }
  }
  return null
}

const CHOICE_ITEM_RE = /^\s*(?:([1-3])[.)、]|([A-Ca-c])[.)、])\s+(.+)$/
const CHOICE_CUE_RE =
  /(?:which\s+(?:one|option|approach|would you|do you|should)|pick\s+(?:one|an option)|choose\s+(?:one|between)|prefer\?|let me know which|which\?|请选择|选哪|你选|你想选|更倾向|偏好哪|要哪种|哪一种|哪一个|方案\s*[A-Ca-c1-3])/i

function cleanChoiceLabel(raw: string, zh: boolean): string | null {
  let label = raw.replace(MULTI_SPACE_RE, ' ').trim()
  // Always strip trailing em/en-dash rationale; strip colon/hyphen rationale when verbose.
  const seps =
    Array.from(label).length > MAX_REPLY_CHIP_CHARS
      ? [' — ', ' – ', ' - ', '：', ': ']
      : [' — ', ' – ']
  for (const sep of seps) {
    const idx = label.indexOf(sep)
    if (idx > 0) {
      const head = label.slice(0, idx).trim()
      if (
        Array.from(head).length >= (zh ? 2 : 3) &&
        Array.from(head).length <= MAX_REPLY_CHIP_CHARS
      ) {
        label = head
        break
      }
    }
  }
  label = label.replace(/[.。!！;；]+$/, '').trim()
  const len = Array.from(label).length
  if (len < 2 || len > MAX_REPLY_CHIP_CHARS) return null
  return label
}

/**
 * Extracts 2-3 numbered/lettered concrete choices ONLY when the tail explicitly
 * asks the user to choose (never from informational summary lists).
 */
function extractTailEnumeratedChoices(cleanedTail: string): string[] {
  const lines = cleanedTail
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length < 2) return []

  const zh = detectTurnLanguage(cleanedTail) === 'zh'
  // Find the last contiguous run of 2-3 numbered (1..3) or lettered (A..C) lines near the tail.
  const scanStart = Math.max(0, lines.length - 8)
  let run: Array<{ kind: 'num' | 'alpha'; text: string; lineIdx: number }> = []
  let bestRun: typeof run = []

  const flushRun = () => {
    if (run.length >= 2 && run.length <= MAX_REPLY_CHIPS) {
      bestRun = run
    }
    run = []
  }

  for (let i = scanStart; i < lines.length; i++) {
    const match = CHOICE_ITEM_RE.exec(lines[i]!)
    if (!match) {
      flushRun()
      continue
    }
    const kind: 'num' | 'alpha' = match[1] ? 'num' : 'alpha'
    const text = match[3]!.trim()
    if (run.length > 0 && run[0]!.kind !== kind) {
      flushRun()
    }
    run.push({ kind, text, lineIdx: i })
  }
  flushRun()

  if (bestRun.length < 2 || bestRun.length > MAX_REPLY_CHIPS) return []

  // Require an explicit choice cue immediately before or after the list (and close to tail).
  const firstIdx = bestRun[0]!.lineIdx
  const lastIdx = bestRun[bestRun.length - 1]!.lineIdx
  if (lines.length - 1 - lastIdx > 2) return []
  const surrounding = [
    ...(firstIdx > 0 ? [lines[firstIdx - 1]!] : []),
    ...lines.slice(lastIdx + 1),
  ].join(' ')
  if (!CHOICE_CUE_RE.test(surrounding)) return []

  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of bestRun) {
    const label = cleanChoiceLabel(entry.text, zh)
    if (!label) continue
    const key = label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(label)
  }
  return out.length >= 2 ? out : []
}

/**
 * Extracts up to 3 explicit actionable reply offers from the tail of a settled
 * assistant message (Chinese & English). Returns `[]` on plain statements.
 */
export function extractReplyOffers(text: string): string[] {
  if (!text?.trim()) return []
  const cleaned = stripReplyMarkup(text).trim()
  if (!cleaned) return []
  const tail =
    cleaned.length > TAIL_SCAN_CHARS ? cleaned.slice(-TAIL_SCAN_CHARS) : cleaned

  const choices = extractTailEnumeratedChoices(tail)
  if (choices.length >= 2) return choices.slice(0, MAX_REPLY_CHIPS)

  const out: string[] = []
  const seen = new Set<string>()
  for (const sentence of splitSentences(tail)) {
    const zh = extractZhOffer(sentence)
    const offer = zh.matchedOpener ? zh.offer : extractEnOffer(sentence)
    if (!offer) continue
    const key = offer.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(offer)
    if (out.length >= MAX_REPLY_CHIPS) break
  }
  return out
}
