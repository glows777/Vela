/**
 * Single-core Projects v2 backend adapter for Global `MemoryPage`:
 * maps `window.vela.projects.memory` (`account` + per-project `project` layers)
 * onto the shared `MemoryPage` / `useMemoryNoteEditor` contract without
 * duplicating the browser UI.
 */

import { useMemo } from 'react'
import type {
  MemoryLintReport,
  MemoryNote,
  MemoryNoteType,
  Project,
} from '../../shared/bridge.ts'
import type { ProjectMemoryLintReport } from '../../shared/projects.ts'
import {
  deleteMemoryNote,
  lintMemoryNotes,
  listMemoryNotes,
  saveMemoryNote,
} from '../owner-api.ts'
import {
  deleteProjectMemoryEntry,
  lintProjectMemory,
  listProjectMemoryFiles,
  readProjectMemoryFile,
  saveProjectMemoryEntry,
} from '../projects/projects-resources-actions.ts'
import {
  shallowEqual,
  useProjectsSelector,
} from '../projects/projects-store.ts'

export type MemoryPageBackend = {
  listNotes: (projectId: string | null) => Promise<MemoryNote[]>
  lintNotes: (projectId: string | null) => Promise<MemoryLintReport[]>
  saveNote: (
    entry: {
      name: string
      description: string
      type: MemoryNoteType
      content: string
    },
    options: { projectId: string | null; targetFilename?: string },
  ) => Promise<string>
  deleteNote: (filename: string, projectId: string | null) => Promise<unknown>
}

export const legacyMemoryBackend: MemoryPageBackend = {
  listNotes: listMemoryNotes,
  lintNotes: lintMemoryNotes,
  saveNote: saveMemoryNote,
  deleteNote: deleteMemoryNote,
}

function mapLintReports(
  reports: readonly ProjectMemoryLintReport[],
  projectId: string | null,
): MemoryLintReport[] {
  return reports.map((report) => ({
    entry: {
      projectId,
      filename: report.filename,
      name: report.name,
      description: '',
      type: 'project',
      content: '',
      filePath: '',
    },
    issues: report.issues.map((issue) => ({
      kind: issue.kind === 'duplicate_name' ? 'duplicate_name' : 'stale_path',
      message: issue.message,
    })),
  }))
}

export const projectsV2MemoryBackend: MemoryPageBackend = {
  async listNotes(projectId) {
    const layer = projectId ? 'project' : 'account'
    const summaries = await listProjectMemoryFiles({
      layer,
      ...(projectId ? { projectSlug: projectId, includeAccount: false } : {}),
    })
    const topics = summaries.filter(
      (item) => item.layer === layer && item.kind === 'topic',
    )
    const details = await Promise.all(
      topics.map((file) =>
        readProjectMemoryFile({
          layer,
          ...(projectId ? { projectSlug: projectId } : {}),
          filename: file.filename,
        }).catch(() => null),
      ),
    )
    const out: MemoryNote[] = []
    for (const detail of details) {
      if (!detail?.entry) continue
      out.push({
        projectId,
        filename: detail.entry.filename,
        name: detail.entry.name,
        description: detail.entry.description,
        type: detail.entry.type,
        content: detail.entry.content,
        filePath: detail.entry.filePath,
        lastWriteAt: detail.entry.lastWriteAt ?? detail.updatedAt,
        lastReadAt: detail.entry.lastReadAt,
      })
    }
    return out
  },

  async lintNotes(projectId) {
    const reports = await lintProjectMemory({
      layer: projectId ? 'project' : 'account',
      ...(projectId ? { projectSlug: projectId, includeAccount: false } : {}),
    }).catch(() => [])
    return mapLintReports(reports, projectId)
  },

  async saveNote(entry, options) {
    const saved = await saveProjectMemoryEntry({
      layer: options.projectId ? 'project' : 'account',
      ...(options.projectId ? { projectSlug: options.projectId } : {}),
      name: entry.name,
      description: entry.description,
      type: entry.type,
      content: entry.content,
      ...(options.targetFilename ? { filename: options.targetFilename } : {}),
    })
    return saved.filename
  },

  async deleteNote(filename, projectId) {
    await deleteProjectMemoryEntry({
      layer: projectId ? 'project' : 'account',
      ...(projectId ? { projectSlug: projectId } : {}),
      filename,
    })
  },
}

export function useProjectsV2MemoryTargets(enabled: boolean): Project[] {
  const v2Projects = useProjectsSelector(
    (snap) => (enabled ? snap.projects : []),
    shallowEqual,
  )
  return useMemo(
    () =>
      v2Projects.map(
        (p) =>
          ({
            id: p.slug,
            channel: 'local',
            name: p.name,
            cwd: p.repos[0]?.path ?? '',
          }) as unknown as Project,
      ),
    [v2Projects],
  )
}
