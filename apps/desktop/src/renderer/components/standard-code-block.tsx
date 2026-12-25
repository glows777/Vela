/**
 * Standard syntax-highlighted fenced Markdown code block with Paper & Ink sticky
 * header (language label, Wrap toggle with horizontal-overflow cue, Copy button),
 * fast incremental Frame-0/streaming highlighting, lazy theme-invariant Shiki v4
 * upgrade once settled, and prose auto-wrap.
 */

import {
  Fragment,
  isValidElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n.tsx'
import {
  highlightLinesSync,
  MAX_SHIKI_HIGHLIGHT_CHARS,
  resolveShikiLanguage,
  useShikiLanguageReady,
} from '../inspector/shiki-highlighter.ts'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { vela } from '../vela.ts'
import {
  type CodeBlockScope,
  consumeCodeBlockHandoff,
  peekCodeBlockState,
  saveCodeBlockState,
} from './code-block-state.ts'
import type { SyntaxTokenKind } from './code-highlight.ts'
import {
  type IncrementalTokenState,
  tokenizeCodeIncremental,
} from './code-highlight-incremental.ts'
import { useCopySweep } from './copy-sweep.ts'

const useBeforePaint =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

const PROSE_WRAP_LANGUAGES: ReadonlySet<string> = new Set([
  'text',
  'txt',
  'plaintext',
  'markdown',
  'md',
  'mdx',
])

/** Reports whether a fenced block's language is prose that wraps by default unless toggled off. */
export function isProseWrapLanguage(language: string): boolean {
  return PROSE_WRAP_LANGUAGES.has(language.trim().toLowerCase())
}

const styles = {
  codeBlock:
    'vela-code-block min-w-0 max-w-full [margin-block-end:0.65em] border border-line rounded-paper bg-code',
  head: 'vela-code-head flex items-center justify-between gap-[var(--vela-space-2)] py-1.5 pr-2.5 pl-[13px] border-b border-line bg-code-head text-muted text-[11.5px] select-none',
  lang: 'font-mono text-[11.5px] leading-[1.3] text-muted',
  actions: 'inline-flex flex-none items-center gap-1',
  action:
    'inline-flex items-center gap-1 py-0.5 px-2 border border-line rounded-[var(--vela-radius-sm)] bg-canvas text-muted text-[11.5px] font-medium leading-[1.4] transition-[background-color,border-color,color] duration-micro ease-standard hover:border-border-strong hover:text-ink aria-pressed:border-border-strong aria-pressed:bg-surface-active aria-pressed:text-ink motion-reduce:transition-none',
  body: 'vela-code-body',
  pre: 'm-0 py-3 px-3.5 overflow-x-auto font-mono text-[length:calc(var(--vela-chat-text-size)-1px)] leading-[1.55] break-normal',
  nowrap: 'whitespace-pre wrap-normal',
  wrap: 'whitespace-pre-wrap wrap-break-word',
} as const

const TOKEN_CLASS: Record<Exclude<SyntaxTokenKind, 'plain'>, string> = {
  kw: 'text-syn-kw font-medium',
  fn: 'text-syn-fn',
  str: 'text-syn-str',
  num: 'text-syn-num',
  type: 'text-syn-type',
  cm: 'text-syn-cm italic',
  op: 'text-syn-op',
}

type CodeChildProps = {
  className?: string
  children?: ReactNode
}

type OverflowState = {
  overflows: boolean
  canScrollLeft: boolean
  canScrollRight: boolean
}

const NO_OVERFLOW: OverflowState = {
  overflows: false,
  canScrollLeft: false,
  canScrollRight: false,
}

function readPlainText(value: ReactNode): string | undefined {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) {
    let out = ''
    for (const item of value) {
      const part = readPlainText(item)
      if (part === undefined) return undefined
      out += part
    }
    return out
  }
  return undefined
}

export function extractCodeChild(children: ReactNode): {
  className?: string
  source?: string
} {
  if (!isValidElement<CodeChildProps>(children)) return {}
  if (typeof children.type !== 'string' || children.type !== 'code') return {}
  const className =
    typeof children.props.className === 'string'
      ? children.props.className
      : undefined
  return { className, source: readPlainText(children.props.children) }
}

export function StandardCodeBlock({
  children,
  className,
  language,
  source,
  scope,
  offset,
  dataSource,
  streaming,
}: {
  children: ReactNode
  className?: string
  language: string
  source?: string
  scope?: CodeBlockScope
  offset?: number
  dataSource?: unknown
  streaming?: boolean
}) {
  const { t } = useI18n()
  const isStreaming = Boolean(streaming ?? scope?.live)
  const defaultWrapped = isProseWrapLanguage(language)
  const [copy, setCopy] = useState<'idle' | 'copied' | 'error'>('idle')
  const { sweeping, sweepNonce, triggerSweep } = useCopySweep()
  const [wrapOverride, setWrapOverride] = useState<boolean | undefined>(
    () => peekCodeBlockState(scope, offset)?.wrapped,
  )
  const wrapped = wrapOverride ?? defaultWrapped
  const wrappedRef = useRef(wrapped)
  wrappedRef.current = wrapped
  const scrollLeftRef = useRef(
    peekCodeBlockState(scope, offset)?.scrollLeft ?? 0,
  )
  const [overflow, setOverflow] = useState<OverflowState>(NO_OVERFLOW)
  const block = useRef<HTMLPreElement>(null)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const measureOverflow = useCallback(() => {
    const el = block.current
    if (!el || wrappedRef.current) {
      setOverflow((prev) =>
        prev.overflows || prev.canScrollLeft || prev.canScrollRight
          ? NO_OVERFLOW
          : prev,
      )
      return
    }
    const maxScroll = el.scrollWidth - el.clientWidth
    const overflows = maxScroll > 1
    const canScrollLeft = overflows && el.scrollLeft > 1
    const canScrollRight = overflows && el.scrollLeft < maxScroll - 1
    setOverflow((prev) =>
      prev.overflows === overflows &&
      prev.canScrollLeft === canScrollLeft &&
      prev.canScrollRight === canScrollRight
        ? prev
        : { overflows, canScrollLeft, canScrollRight },
    )
  }, [])

  useBeforePaint(() => {
    const saved = consumeCodeBlockHandoff(scope, offset)
    if (!saved) return
    scrollLeftRef.current = saved.scrollLeft
    if (saved.wrapped !== wrappedRef.current) {
      wrappedRef.current = saved.wrapped
      setWrapOverride(saved.wrapped)
    }
    const el = block.current
    if (el && !saved.wrapped && saved.scrollLeft > 0) {
      el.scrollLeft = saved.scrollLeft
    }
  }, [scope, offset])

  useEffect(() => {
    const el = block.current
    if (!el) return
    measureOverflow()
    if (wrapped || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measureOverflow)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [measureOverflow, wrapped])

  useEffect(() => {
    if (source === undefined) return
    measureOverflow()
  }, [measureOverflow, source])

  useEffect(() => {
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current)
    }
  }, [])

  const shikiLang = useMemo(() => resolveShikiLanguage(language), [language])
  const shikiEligible = Boolean(
    !isStreaming &&
      shikiLang &&
      source !== undefined &&
      source.length > 0 &&
      source.length <= MAX_SHIKI_HIGHLIGHT_CHARS,
  )
  const shikiReadyTick = useShikiLanguageReady(shikiLang, shikiEligible)
  const shikiLines = useMemo(() => {
    void shikiReadyTick
    if (!shikiEligible || !shikiLang || !source) return null
    return highlightLinesSync(source, shikiLang)
  }, [shikiEligible, shikiLang, source, shikiReadyTick])

  const tokenCacheRef = useRef<IncrementalTokenState | null>(null)
  const tokens = useMemo(() => {
    if (source === undefined || shikiLines !== null) return undefined
    const next = tokenizeCodeIncremental(
      tokenCacheRef.current,
      source,
      language,
    )
    tokenCacheRef.current = next
    return next.tokens
  }, [source, language, shikiLines])

  const handleCopy = () => {
    const text = source ?? block.current?.textContent ?? ''
    if (resetTimer.current) clearTimeout(resetTimer.current)
    void vela.copyMessageCode(text.replace(/\n$/, '')).then(
      () => {
        setCopy('copied')
        triggerSweep()
        resetTimer.current = setTimeout(() => setCopy('idle'), 1800)
      },
      () => {
        setCopy('error')
        resetTimer.current = setTimeout(() => setCopy('idle'), 2200)
      },
    )
  }

  const copyLabel =
    copy === 'copied'
      ? t('common.action.copied')
      : copy === 'error'
        ? t('common.action.copyFailed')
        : t('common.action.copy')

  const showOverflowCue = !wrapped && overflow.overflows

  return (
    <div
      className={styles.codeBlock}
      data-source={typeof dataSource === 'string' ? dataSource : undefined}
      data-overflows={showOverflowCue ? 'true' : undefined}
    >
      <div className={styles.head}>
        <span className={styles.lang}>{language}</span>
        <div className={styles.actions}>
          <button
            type="button"
            className={cn(styles.action, 'vela-code-wrap-btn')}
            aria-pressed={wrapped}
            data-overflow-cue={showOverflowCue ? 'true' : undefined}
            onClick={() => {
              const next = !wrappedRef.current
              wrappedRef.current = next
              setWrapOverride(next)
              saveCodeBlockState(
                scope,
                offset,
                {
                  wrapped: next,
                  scrollLeft: scrollLeftRef.current,
                },
                defaultWrapped,
              )
              if (!next && scrollLeftRef.current > 0) {
                const target = scrollLeftRef.current
                requestAnimationFrame(() => {
                  if (block.current && !wrappedRef.current) {
                    block.current.scrollLeft = target
                    measureOverflow()
                  }
                })
              }
            }}
          >
            {wrapped ? t('chat.code.noWrap') : t('chat.code.wrap')}
          </button>
          <button type="button" className={styles.action} onClick={handleCopy}>
            <CopyIcon copied={copy === 'copied'} size={11} />
            {copyLabel}
          </button>
        </div>
      </div>
      <div
        className={styles.body}
        data-overflow-left={overflow.canScrollLeft ? 'true' : undefined}
        data-overflow-right={overflow.canScrollRight ? 'true' : undefined}
        data-copy-sweep={sweeping ? 'true' : undefined}
      >
        {sweeping ? (
          <span
            key={sweepNonce}
            className="vela-copy-sweep-overlay"
            data-copy-sweep-overlay="true"
            aria-hidden="true"
          />
        ) : null}
        <pre
          ref={block}
          className={cn(styles.pre, wrapped ? styles.wrap : styles.nowrap)}
          onScroll={(event) => {
            if (wrappedRef.current) return
            measureOverflow()
            const left = event.currentTarget.scrollLeft
            if (left === scrollLeftRef.current) return
            scrollLeftRef.current = left
            saveCodeBlockState(
              scope,
              offset,
              {
                wrapped: wrappedRef.current,
                scrollLeft: left,
              },
              defaultWrapped,
            )
          }}
        >
          {shikiLines !== null ? (
            <code
              className={className}
              data-language={language}
              data-highlighter="shiki"
            >
              {shikiLines.map((line, lineIndex) => (
                <Fragment key={line.lineNumber}>
                  {line.spans.map((span) =>
                    span.kind === 'plain' ? (
                      span.text
                    ) : (
                      <span
                        key={span.key}
                        className={TOKEN_CLASS[span.kind]}
                        data-token={span.kind}
                      >
                        {span.text}
                      </span>
                    ),
                  )}
                  {lineIndex < shikiLines.length - 1 ? '\n' : null}
                </Fragment>
              ))}
            </code>
          ) : tokens !== undefined ? (
            <code
              className={className}
              data-language={language}
              data-highlighter="incremental"
            >
              {tokens.map((token) =>
                token.kind === 'plain' ? (
                  token.text
                ) : (
                  <span
                    key={`${token.offset}:${token.kind}`}
                    className={TOKEN_CLASS[token.kind]}
                    data-token={token.kind}
                  >
                    {token.text}
                  </span>
                ),
              )}
            </code>
          ) : (
            children
          )}
        </pre>
      </div>
    </div>
  )
}
