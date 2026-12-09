import { useState } from 'react'
import { Button } from '../ui/button.tsx'
import styles from './memory-page.module.css'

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
  const [expanded, setExpanded] = useState(false)
  if (issues.length === 0) return null
  const visible = expanded ? issues : issues.slice(0, COLLAPSED_LIMIT)
  const hiddenCount = issues.length - visible.length

  return (
    <div className={styles.lintNote} role="status">
      <strong>Memory lint ({issues.length})</strong>
      <ul className={styles.lintList}>
        {visible.map((issue) => (
          <li key={issue.key}>
            {onSelectNote ? (
              <button
                type="button"
                className={styles.lintLink}
                onClick={() => onSelectNote(issue.name)}
              >
                <code>{issue.name}</code>
              </button>
            ) : (
              <code>{issue.name}</code>
            )}
            : {issue.message}
          </li>
        ))}
      </ul>
      {hiddenCount > 0 || expanded ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setExpanded((cur) => !cur)}
        >
          {expanded ? 'Show fewer' : `Show ${hiddenCount} more`}
        </Button>
      ) : null}
    </div>
  )
}
