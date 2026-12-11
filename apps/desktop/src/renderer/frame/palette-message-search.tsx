import { useEffect, useState } from 'react'
import type {
  DesktopMessageHit,
  MessageTarget,
} from '../../shared/message-search.ts'
import { errorMessage } from '../errors.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import type { CommandPaletteItem } from './command-palette-model.ts'

export type PaletteMessageProps = {
  projectId?: string
  onMessage: (target: MessageTarget) => void
  onScopeChange?: () => void
}

export function usePaletteMessages(
  open: boolean,
  query: string,
  { projectId, onMessage, onScopeChange }: PaletteMessageProps,
) {
  const [scope, setScope] = useState<'all' | 'project'>('all')
  const [response, setResponse] = useState<{
    key: string
    hits: DesktopMessageHit[]
    error?: string
  }>()
  const term = open ? query.trim() : ''
  const project = scope === 'project' ? projectId : undefined
  const key = JSON.stringify([term, project])
  useEffect(() => {
    if (!open) {
      setScope('all')
      setResponse(undefined)
    }
    if (!term) return
    let active = true
    const timer = window.setTimeout(() => {
      void vela
        .searchMessages({ query: term, projectId: project })
        .then((hits) => {
          if (active) setResponse({ key, hits })
        })
        .catch((cause) => {
          if (active) setResponse({ key, hits: [], error: errorMessage(cause) })
        })
    }, 180)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [open, term, project, key])
  const result = term && response?.key === key ? response : undefined
  const items: CommandPaletteItem[] = (result?.hits ?? []).map((hit) => ({
    id: JSON.stringify([hit.sessionId, hit.messageId]),
    group: 'Messages',
    iconKind: 'session',
    label: hit.snippet,
    detail: [hit.sessionTitle, hit.archived && 'Resolved']
      .filter(Boolean)
      .join(' · '),
    onSelect: () =>
      onMessage({
        sessionId: hit.sessionId,
        messageId: hit.messageId,
        projectId: hit.projectId,
        sessionTitle: hit.sessionTitle,
      }),
  }))
  const controls = (
    <MacSegmented
      label="Message search scope"
      value={project ? 'project' : 'all'}
      onChange={(next) => {
        setScope(next)
        onScopeChange?.()
      }}
      options={[
        { value: 'all', label: 'All' },
        { value: 'project', label: 'Current project', disabled: !projectId },
      ]}
    />
  )
  return { items, controls, error: result?.error, pending: !!term && !result }
}
