import {
  type ComponentPropsWithoutRef,
  isValidElement,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ExtraProps } from 'react-markdown'
import { ArtifactCard } from '../artifacts/artifact-card.tsx'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { MermaidFigure } from '../artifacts/mermaid-figure.tsx'
import { useI18n } from '../i18n.tsx'
import { IntelligentUiBlock } from '../intelligent-ui/index.ts'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { vela } from '../vela.ts'
import {
  type CodeBlockScope,
  CodeBlockScopeContext,
  consumeCodeBlockHandoff,
  peekCodeBlockState,
  saveCodeBlockState,
} from './code-block-state.ts'
import {
  normalizeCodeLanguage,
  type SyntaxTokenKind,
} from './code-highlight.ts'
import {
  type IncrementalTokenState,
  tokenizeCodeIncremental,
} from './code-highlight-incremental.ts'

const useBeforePaint =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

const styles = {
  codeBlock:
    'min-w-0 max-w-full [margin-block-end:0.65em] overflow-hidden border border-line rounded-paper bg-code',
  head: 'flex items-center justify-between gap-[var(--vela-space-2)] py-1.5 pr-2.5 pl-[13px] border-b border-line bg-code-head text-muted text-[11.5px] select-none',
  lang: 'font-mono text-[11.5px] leading-[1.3] text-muted',
  actions: 'inline-flex flex-none items-center gap-1',
  action:
    'inline-flex items-center gap-1 py-0.5 px-2 border border-line rounded-[var(--vela-radius-sm)] bg-canvas text-muted text-[11.5px] font-medium leading-[1.4] transition-[background-color,border-color,color] duration-micro ease-standard hover:border-border-strong hover:text-ink aria-pressed:border-border-strong aria-pressed:bg-surface-active aria-pressed:text-ink motion-reduce:transition-none',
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

function extractCodeChild(children: ReactNode): {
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

function StandardCodeBlock({
  children,
  className,
  language,
  source,
  scope,
  offset,
  dataSource,
}: {
  children: ReactNode
  className?: string
  language: string
  source?: string
  scope?: CodeBlockScope
  offset?: number
  dataSource?: unknown
}) {
  const { t } = useI18n()
  const [copy, setCopy] = useState<'idle' | 'copied' | 'error'>('idle')
  const [wrapped, setWrapped] = useState(
    () => peekCodeBlockState(scope, offset)?.wrapped ?? false,
  )
  const wrappedRef = useRef(wrapped)
  wrappedRef.current = wrapped
  const scrollLeftRef = useRef(
    peekCodeBlockState(scope, offset)?.scrollLeft ?? 0,
  )
  const block = useRef<HTMLPreElement>(null)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useBeforePaint(() => {
    const saved = consumeCodeBlockHandoff(scope, offset)
    if (!saved) return
    scrollLeftRef.current = saved.scrollLeft
    if (saved.wrapped !== wrappedRef.current) {
      wrappedRef.current = saved.wrapped
      setWrapped(saved.wrapped)
    }
    const el = block.current
    if (el && !saved.wrapped && saved.scrollLeft > 0) {
      el.scrollLeft = saved.scrollLeft
    }
  }, [scope, offset])

  useEffect(() => {
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current)
    }
  }, [])

  const tokenCacheRef = useRef<IncrementalTokenState | null>(null)
  const tokens = useMemo(() => {
    if (source === undefined) return undefined
    const next = tokenizeCodeIncremental(
      tokenCacheRef.current,
      source,
      language,
    )
    tokenCacheRef.current = next
    return next.tokens
  }, [source, language])

  const handleCopy = () => {
    const text = source ?? block.current?.textContent ?? ''
    if (resetTimer.current) clearTimeout(resetTimer.current)
    void vela.copyMessageCode(text.replace(/\n$/, '')).then(
      () => {
        setCopy('copied')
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

  return (
    <div
      className={styles.codeBlock}
      data-source={typeof dataSource === 'string' ? dataSource : undefined}
    >
      <div className={styles.head}>
        <span className={styles.lang}>{language}</span>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.action}
            aria-pressed={wrapped}
            onClick={() => {
              const next = !wrappedRef.current
              wrappedRef.current = next
              setWrapped(next)
              saveCodeBlockState(scope, offset, {
                wrapped: next,
                scrollLeft: scrollLeftRef.current,
              })
              if (!next && scrollLeftRef.current > 0) {
                const target = scrollLeftRef.current
                requestAnimationFrame(() => {
                  if (block.current && !wrappedRef.current) {
                    block.current.scrollLeft = target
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
      <pre
        ref={block}
        className={cn(styles.pre, wrapped ? styles.wrap : styles.nowrap)}
        onScroll={(event) => {
          if (wrappedRef.current) return
          const left = event.currentTarget.scrollLeft
          if (left === scrollLeftRef.current) return
          scrollLeftRef.current = left
          saveCodeBlockState(scope, offset, {
            wrapped: wrappedRef.current,
            scrollLeft: left,
          })
        }}
      >
        {tokens !== undefined ? (
          <code className={className} data-language={language}>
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
  )
}

/**
 * Fenced Markdown code block with a dedicated D1 header bar (language tag, Wrap toggle,
 * opaque Copy button), synchronous Paper & Ink syntax highlighting, inline Mermaid
 * diagrams, Artifact cards, and live `vela-ui` Intelligent UI surfaces.
 */
export function CodeBlock({
  children,
  node,
}: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const scope = useContext(CodeBlockScopeContext)
  const artifactsCtx = useSessionArtifactsContext()
  const rawOffset = node?.position?.start.offset
  const offset =
    rawOffset !== undefined ? rawOffset + (scope?.baseOffset ?? 0) : undefined

  const { className, source } = extractCodeChild(children)
  const language = normalizeCodeLanguage(className)
  const rawLangToken =
    className
      ?.match(/language-([^\s]+)/i)?.[1]
      ?.trim()
      .toLowerCase() ?? ''
  const isIntelligentUi = language === 'vela-ui' || rawLangToken === 'vela-ui'
  const isMermaid =
    !isIntelligentUi &&
    (language === 'mermaid' ||
      rawLangToken === 'mermaid' ||
      rawLangToken === 'mmd')
  const artifactLang = isIntelligentUi
    ? null
    : isMermaid
      ? 'mermaid'
      : rawLangToken === 'html' ||
          rawLangToken === 'htm' ||
          rawLangToken === 'svg' ||
          rawLangToken === 'jsx' ||
          rawLangToken === 'tsx'
        ? rawLangToken
        : language === 'html' ||
            language === 'svg' ||
            language === 'jsx' ||
            language === 'tsx'
          ? language
          : null
  const matchedArtifact = useMemo(() => {
    if (!artifactsCtx || !artifactLang || source === undefined) return undefined
    return artifactsCtx.findInlineArtifact({
      messageId: scope?.messageId,
      language: artifactLang,
      source,
    })
  }, [artifactsCtx, artifactLang, scope?.messageId, source])

  const dataSource = node?.properties['data-source']

  if (isIntelligentUi && source !== undefined) {
    return (
      <IntelligentUiBlock
        source={source}
        streaming={Boolean(scope?.live)}
        blockScope={scope}
        offset={offset}
        dataSource={dataSource}
        fallback={
          <StandardCodeBlock
            className={className}
            language={language}
            source={source}
            scope={scope}
            offset={offset}
            dataSource={dataSource}
          >
            {children}
          </StandardCodeBlock>
        }
      />
    )
  }

  if (isMermaid && source !== undefined) {
    return (
      <MermaidFigure
        source={source}
        title={matchedArtifact?.title}
        streaming={Boolean(scope?.live)}
        dataSource={dataSource}
        onOpen={
          matchedArtifact && artifactsCtx
            ? () => artifactsCtx.openArtifact(matchedArtifact.id)
            : undefined
        }
      />
    )
  }

  if (matchedArtifact?.inlineBlockCard && artifactsCtx) {
    return (
      <div className="[margin-block-end:0.75em]" data-source={dataSource}>
        <ArtifactCard
          artifact={matchedArtifact}
          isOpen={
            artifactsCtx.panelOpen &&
            artifactsCtx.activeArtifactId === matchedArtifact.id
          }
          onOpen={() => artifactsCtx.openArtifact(matchedArtifact.id)}
        />
      </div>
    )
  }

  return (
    <StandardCodeBlock
      className={className}
      language={language}
      source={source}
      scope={scope}
      offset={offset}
      dataSource={dataSource}
    >
      {children}
    </StandardCodeBlock>
  )
}
