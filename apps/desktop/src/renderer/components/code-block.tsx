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
import { vela } from '../vela.ts'
import styles from './code-block.module.css'
import {
  normalizeCodeLanguage,
  type SyntaxTokenKind,
  tokenizeCode,
} from './code-highlight.ts'

const TOKEN_CLASS: Record<Exclude<SyntaxTokenKind, 'plain'>, string> = {
  kw: styles.kw!,
  fn: styles.fn!,
  str: styles.str!,
  num: styles.num!,
  type: styles.type!,
  cm: styles.cm!,
  op: styles.op!,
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
        className={wrapped ? `${styles.pre} ${styles.wrap}` : styles.pre}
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
