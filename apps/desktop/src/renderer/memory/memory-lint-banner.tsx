import { useState } from 'react'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { styles } from './memory-page-styles.ts'

export type LintIssueItem = {
  key: string
  noteKey?: string
  name: string
  message: string
}

const COLLAPSED_LIMIT = 5

export function MemoryLintBanner({
  issues,
  onSelectNote,
}: {
  issues: readonly LintIssueItem[]
  onSelectNote?: (name: string) => void
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  if (issues.length === 0) return null
  const head = issues.slice(0, COLLAPSED_LIMIT)
  const overflow = issues.slice(COLLAPSED_LIMIT)
  const renderIssue = (issue: LintIssueItem) => (
    <li key={issue.key}>
      {onSelectNote ? (
        <button type="button" onClick={() => onSelectNote(issue.name)}>
          <code>{issue.name}</code>
        </button>
      ) : (
        <code>{issue.name}</code>
      )}
      : {issue.message}
    </li>
  )

  return (
    <div className={styles.lintNote} role="status">
      <strong>
        {t('projects.memory.lintHeading', { count: issues.length })}
      </strong>
      <ul className={styles.lintList}>{head.map(renderIssue)}</ul>
      {overflow.length > 0 ? (
        <>
          <Collapsible open={expanded}>
            <ul className={styles.lintList}>{overflow.map(renderIssue)}</ul>
          </Collapsible>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setExpanded((cur) => !cur)}
          >
            {expanded
              ? t('projects.memory.lintShowFewer')
              : t('projects.memory.lintShowMore', { count: overflow.length })}
          </Button>
        </>
      ) : null}
    </div>
  )
}
