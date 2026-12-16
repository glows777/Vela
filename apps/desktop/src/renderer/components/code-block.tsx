import {
  type ComponentPropsWithoutRef,
  isValidElement,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ExtraProps } from 'react-markdown'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import {
  normalizeCodeLanguage,
  type SyntaxTokenKind,
  tokenizeCode,
} from './code-highlight.ts'

const styles = {
  codeBlock:
    'min-w-0 max-w-full [margin-block-end:0.65em] overflow-hidden border border-line rounded-paper bg-code',
  head: 'flex items-center justify-between gap-[var(--vela-space-2)] py-1.5 pr-2.5 pl-[13px] border-b border-line bg-code-head text-muted text-[11.5px] select-none',
  lang: 'font-mono text-[11.5px] leading-[1.3] text-muted',
  actions: 'inline-flex flex-none items-center gap-1',
  action:
    'py-0.5 px-2 border border-line rounded-[var(--vela-radius-sm)] bg-canvas text-muted text-[11.5px] font-medium leading-[1.4] transition-[background-color,border-color,color] duration-micro ease-standard hover:border-border-strong hover:text-ink aria-pressed:border-border-strong aria-pressed:bg-surface-active aria-pressed:text-ink motion-reduce:transition-none',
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

/**
 * Fenced Markdown code block with a dedicated D1 header bar (language tag, Wrap toggle,
 * opaque Copy button) and synchronous Paper & Ink syntax highlighting.
 */
export function CodeBlock({
  children,
  node,
}: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const [copy, setCopy] = useState<'Copy' | 'Copied' | 'Could not copy'>('Copy')
  const [wrapped, setWrapped] = useState(false)
  const block = useRef<HTMLPreElement>(null)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current)
    }
  }, [])

  const { className, source } = extractCodeChild(children)
  const language = normalizeCodeLanguage(className)
  const tokens = useMemo(
    () => (source !== undefined ? tokenizeCode(source, language) : undefined),
    [source, language],
  )

  const handleCopy = () => {
    const text = source ?? block.current?.textContent ?? ''
    if (resetTimer.current) clearTimeout(resetTimer.current)
    void vela.copyMessageCode(text.replace(/\n$/, '')).then(
      () => {
        setCopy('Copied')
        resetTimer.current = setTimeout(() => setCopy('Copy'), 1800)
      },
      () => {
        setCopy('Could not copy')
        resetTimer.current = setTimeout(() => setCopy('Copy'), 2200)
      },
    )
  }

  return (
    <div
      className={styles.codeBlock}
      data-source={node?.properties['data-source']}
    >
      <div className={styles.head}>
        <span className={styles.lang}>{language}</span>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.action}
            aria-pressed={wrapped}
            onClick={() => setWrapped((value) => !value)}
          >
            {wrapped ? 'No wrap' : 'Wrap'}
          </button>
          <button type="button" className={styles.action} onClick={handleCopy}>
            {copy}
          </button>
        </div>
      </div>
      <pre
        ref={block}
        className={cn(styles.pre, wrapped ? styles.wrap : styles.nowrap)}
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
