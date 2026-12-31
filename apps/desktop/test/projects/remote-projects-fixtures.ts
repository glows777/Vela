/**
 * Shared fixture builders for remote-projects store and UI tests.
 */

import type { HerdrTerminal } from '../../src/shared/herdr.ts'
import type {
  ProjectMessage,
  ProjectRecord,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type { RemoteHostSummary } from '../../src/shared/remote-hosts.ts'
import {
  makeProject as makeBaseProject,
  makeTerminal as makeBaseTerminal,
  makeThread as makeBaseThread,
} from '../support/fixtures.ts'

const FIXED_NOW = Date.UTC(2026, 11, 29, 12, 0, 0)

export function makeRemoteHost(
  id: string,
  overrides: Partial<RemoteHostSummary> = {},
): RemoteHostSummary {
  return {
    id,
    name: id === 'mbp' ? 'MacBook Pro' : id,
    baseUrl: `https://${id}.tailnet.ts.net`,
    serverId: `srv-${id}`,
    source: 'hc_import',
    addedAt: 1000,
    updatedAt: 2000,
    status: {
      state: 'connected',
      latencyMs: 18,
      lastConnectedAt: 2000,
    },
    hasToken: true,
    tokenStorage: 'safeStorage',
    ...overrides,
  }
}

export function makeRemoteProject(
  slug: string,
  overrides: Partial<ProjectRecord> = {},
): ProjectRecord {
  return makeBaseProject(slug, slug === 'vela-core' ? 'Vela Core' : slug, {
    id: `proj-${overrides.hostId ?? 'local'}-${slug}`,
    goal: 'Ship multi-host projects cleanly',
    repos: [
      {
        id: 'repo-1',
        path: `/Users/dev/code/${slug}`,
        machine: null,
        defaultBranch: 'main',
      },
    ],
    worktreeSetupScript: '.vela/worktree-setup.sh',
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    ...overrides,
  })
}

export function makeRemoteThread(
  id: string,
  overrides: Partial<ProjectThreadRef> = {},
): ProjectThreadRef {
  return makeBaseThread(id, {
    title: `Thread ${id}`,
    branch: `feat/${id}`,
    worktreePath: `/tmp/wt/${id}`,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    ...overrides,
  })
}

export function makeRemoteTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal(address, {
    machine: null,
    name: address,
    cwd: '/Users/dev/code/vela-core',
    created_ms: FIXED_NOW,
    rows: 36,
    keep: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: FIXED_NOW,
    identity: '',
    ...overrides,
  })
}

export function makeRemoteProjectMessage(
  id: string,
  projectSlug: string,
  content: string,
  target = 'channel',
): ProjectMessage {
  return {
    id,
    projectSlug,
    target,
    author: { kind: 'coordinator' },
    content,
    timestamp: Date.UTC(2026, 11, 29, 12, 5, 0),
  }
}
