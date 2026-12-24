import { type ComponentPropsWithoutRef, useContext, useMemo } from 'react'
import type { ExtraProps } from 'react-markdown'
import { ArtifactCard } from '../artifacts/artifact-card.tsx'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { MermaidFigure } from '../artifacts/mermaid-figure.tsx'
import { IntelligentUiBlock } from '../intelligent-ui/index.ts'
import { CodeBlockScopeContext } from './code-block-state.ts'
import { normalizeCodeLanguage } from './code-highlight.ts'
import { extractCodeChild, StandardCodeBlock } from './standard-code-block.tsx'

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
