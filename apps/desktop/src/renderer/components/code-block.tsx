import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  useContext,
  useMemo,
} from 'react'
import type { ExtraProps } from 'react-markdown'
import { ArtifactCard } from '../artifacts/artifact-card.tsx'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { MermaidFigure } from '../artifacts/mermaid-figure.tsx'
import { IntelligentUiBlock } from '../intelligent-ui/index.ts'
import {
  type CodeBlockScope,
  CodeBlockScopeContext,
} from './code-block-state.ts'
import { normalizeCodeLanguage } from './code-highlight.ts'
import { extractCodeChild, StandardCodeBlock } from './standard-code-block.tsx'

function resolveArtifactLanguage(
  rawLangToken: string,
  language: string,
): string | null {
  if (
    language === 'mermaid' ||
    rawLangToken === 'mermaid' ||
    rawLangToken === 'mmd'
  ) {
    return 'mermaid'
  }
  if (
    rawLangToken === 'html' ||
    rawLangToken === 'htm' ||
    rawLangToken === 'svg' ||
    rawLangToken === 'jsx' ||
    rawLangToken === 'tsx'
  ) {
    return rawLangToken
  }
  if (
    language === 'html' ||
    language === 'svg' ||
    language === 'jsx' ||
    language === 'tsx'
  ) {
    return language
  }
  return null
}

/**
 * Renders a code block given parsed language & source directly (shared between
 * Markdown `<pre>` `CodeBlock` and host-projected `DisplaySegmentsView`).
 */
export function ResolvedCodeBlock({
  className,
  rawLangToken,
  source,
  scope,
  offset,
  dataSource,
  streaming,
  fallbackTitle,
  children,
}: {
  className?: string
  rawLangToken: string
  source?: string
  scope?: CodeBlockScope
  offset?: number
  dataSource?: unknown
  streaming?: boolean
  fallbackTitle?: string
  children: ReactNode
}) {
  const artifactsCtx = useSessionArtifactsContext()
  const language = normalizeCodeLanguage(className)
  const isIntelligentUi = language === 'vela-ui' || rawLangToken === 'vela-ui'
  const artifactLang = isIntelligentUi
    ? null
    : resolveArtifactLanguage(rawLangToken, language)
  const isMermaid = artifactLang === 'mermaid'
  const isStreaming = Boolean(streaming ?? scope?.live)

  const matchedArtifact = useMemo(() => {
    if (!artifactsCtx || !artifactLang || source === undefined) return undefined
    return artifactsCtx.findInlineArtifact({
      messageId: scope?.messageId,
      language: artifactLang,
      source,
    })
  }, [artifactsCtx, artifactLang, scope?.messageId, source])

  if (isIntelligentUi && source !== undefined) {
    return (
      <IntelligentUiBlock
        source={source}
        streaming={isStreaming}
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
            streaming={isStreaming}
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
        title={matchedArtifact?.title ?? fallbackTitle}
        streaming={isStreaming}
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
      streaming={isStreaming}
    >
      {children}
    </StandardCodeBlock>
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
  const rawOffset = node?.position?.start.offset
  const offset =
    rawOffset !== undefined ? rawOffset + (scope?.baseOffset ?? 0) : undefined

  const { className, source } = extractCodeChild(children)
  const rawLangToken =
    className
      ?.match(/language-([^\s]+)/i)?.[1]
      ?.trim()
      .toLowerCase() ?? ''

  return (
    <ResolvedCodeBlock
      className={className}
      rawLangToken={rawLangToken}
      source={source}
      scope={scope}
      offset={offset}
      dataSource={node?.properties['data-source']}
    >
      {children}
    </ResolvedCodeBlock>
  )
}
