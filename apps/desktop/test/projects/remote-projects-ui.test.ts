import { afterEach, describe, expect, test } from 'bun:test'
import { createElement, createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { OpenArtifactsNativeBroker } from '../../src/main/artifacts/open-artifacts-broker.ts'
import {
  isRemoteHerdrAddress,
  prependHerdrOpenArtifactContext,
  readHerdrOpenArtifactContextPrefix,
} from '../../src/renderer/artifacts/herdr-artifacts-hook.ts'
import { buildAppPaletteItems } from '../../src/renderer/frame/app-palette.ts'
import { buildHerdrAgentContextMenuItems } from '../../src/renderer/herdr/herdr-agent-context-menu.ts'
import { HerdrTopbar } from '../../src/renderer/herdr/herdr-topbar.tsx'
import { HerdrTopbarMenu } from '../../src/renderer/herdr/herdr-topbar-menu.tsx'
import { useHerdrConversationSource } from '../../src/renderer/herdr/use-herdr-conversation-source.ts'
import {
  HomeProjectsNeedsItems,
  useHomeProjects,
} from '../../src/renderer/home/home-projects.tsx'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { LibraryPreviewDialog } from '../../src/renderer/projects/library-preview-dialog.tsx'
import { LibraryTreeRows } from '../../src/renderer/projects/library-tree-view.tsx'
import { OverviewLibraryTab } from '../../src/renderer/projects/overview-library.tsx'
import {
  MoveToProjectList,
  NewProjectForm,
} from '../../src/renderer/projects/project-crud-dialogs.tsx'
import { openAttachedOutput } from '../../src/renderer/projects/project-message-helpers.ts'
import {
  applyProjectMessageEvent,
  resetProjectMessagesStoreForTest,
} from '../../src/renderer/projects/project-messages-store.ts'
import { ProjectSettingsGeneralTab } from '../../src/renderer/projects/project-settings-general.tsx'
import { ProjectSettingsReposTab } from '../../src/renderer/projects/project-settings-repos.tsx'
import { ProjectWorkspacePage } from '../../src/renderer/projects/project-workspace-page.tsx'
import { buildProjectsPaletteItems } from '../../src/renderer/projects/projects-palette.ts'
import {
  applyProjectsBridgeEvent,
  refreshProjectsList,
  refreshRemoteHostProjects,
  resetProjectsStoreForTest,
} from '../../src/renderer/projects/projects-store.ts'
import { RemoteHostStrip } from '../../src/renderer/projects/remote-host-strip.tsx'
import {
  applyRemoteHostsEvent,
  resetRemoteHostsStoreForTest,
} from '../../src/renderer/projects/remote-hosts-store.ts'
import { SidebarProjects } from '../../src/renderer/projects/sidebar-projects.tsx'
import { ThreadDrilldown } from '../../src/renderer/projects/thread-drilldown.tsx'
import { ThreadFullscreenDialog } from '../../src/renderer/projects/thread-fullscreen-dialog.tsx'
import { Dialog } from '../../src/renderer/ui/dialog.tsx'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'
import type {
  LibraryNode,
  P2PApprovalRequest,
  ProjectMessage,
  ProjectRecord,
  ProjectThreadProposal,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type { ProjectsBridge } from '../../src/shared/projects-bridge.ts'
import type { RemoteHostSummary } from '../../src/shared/remote-hosts.ts'

const origWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  resetProjectsStoreForTest()
  resetProjectMessagesStoreForTest()
  resetRemoteHostsStoreForTest()
  applyLocalePreference('en', undefined, false)
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

function makeHost(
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

function makeProject(
  slug: string,
  overrides: Partial<ProjectRecord> = {},
): ProjectRecord {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0)
  return {
    schemaVersion: 1,
    id: `proj-${overrides.hostId ?? 'local'}-${slug}`,
    slug,
    name: slug === 'vela-core' ? 'Vela Core' : slug,
    goal: 'Ship multi-host projects cleanly',
    repos: [
      {
        id: 'repo-1',
        path: `/Users/dev/code/${slug}`,
        machine: null,
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'sonnet-4' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    useAccountMemory: true,
    p2pEnabled: true,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '.vela/worktree-setup.sh',
    pinned: false,
    archived: false,
    mainTerminalAddress: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeThread(
  id: string,
  overrides: Partial<ProjectThreadRef> = {},
): ProjectThreadRef {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0)
  return {
    id,
    title: `Thread ${id}`,
    terminalAddress: `t-${id}`,
    machine: null,
    engine: 'codex',
    status: 'working',
    pinned: false,
    branch: `feat/${id}`,
    worktreePath: `/tmp/wt/${id}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0)
  return {
    address,
    machine: null,
    name: address,
    title: address,
    cwd: '/Users/dev/code/vela-core',
    argv: ['claude'],
    state: 'live',
    created_ms: now,
    finished_ms: null,
    pid: 1001,
    cols: 120,
    rows: 36,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude' },
    status_ms: now,
    parent: null,
    labels: {},
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: '',
    engine: 'claude',
    ...overrides,
  }
}

function makeMessage(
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

function makeHerdrSnapshot(
  overrides: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/hc.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: [],
    terminals: [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
    ...overrides,
  }
}

describe('SidebarProjects zero-noise 0-host vs multi-host collapsible groups', () => {
  test('renders 0 remote host sub-headers when no remote hosts exist', () => {
    applyProjectsBridgeEvent({
      type: 'project_created',
      project: makeProject('vela-core', { name: 'Vela Core' }),
    })

    const html = renderToStaticMarkup(
      createElement(SidebarProjects, {
        current: 'project:vela-core',
        showJumpBadges: false,
        onSelectProject: () => {},
        onNewProject: () => {},
      }),
    )

    expect(html).toContain('data-sidebar-project="vela-core"')
    expect(html).not.toContain('data-sidebar-remote-host=')
    expect(html).not.toContain('data-sidebar-new-remote-project=')
  })

  test('renders local projects at top and collapsible remote host groups with status dots and hover + buttons', async () => {
    const localProj = makeProject('vela-core', { name: 'Local Core' })
    const remoteProj = makeProject('vela-core', {
      name: 'Remote Core',
      hostId: 'mbp',
      hostName: 'MacBook Pro',
    })
    const waitingThread = makeThread('th-w1', { status: 'waiting_human' })
    const workingThread = makeThread('th-r1', { status: 'working' })

    const projectsBridge = {
      listProjects: async () => [localProj, remoteProj],
      info: async (params: { projectSlug: string; hostId?: string }) => ({
        project: params.hostId === 'mbp' ? remoteProj : localProj,
        instructions: '',
        threads: [params.hostId === 'mbp' ? waitingThread : workingThread],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge
    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: projectsBridge },
    }

    await refreshProjectsList()
    delete (globalThis as { window?: unknown }).window
    applyRemoteHostsEvent({
      type: 'hosts_updated',
      hosts: [
        makeHost('mbp', {
          name: 'MacBook Pro',
          status: { state: 'connected', latencyMs: 12, lastConnectedAt: 10 },
        }),
        makeHost('linux-box', {
          name: 'Linux Dev',
          status: {
            state: 'reconnecting',
            latencyMs: null,
            lastConnectedAt: 5,
          },
        }),
        makeHost('studio', {
          name: 'Mac Studio',
          status: {
            state: 'auth_required',
            latencyMs: null,
            lastConnectedAt: 1,
          },
        }),
      ],
    })

    const html = renderToStaticMarkup(
      createElement(SidebarProjects, {
        current: 'project:@mbp/vela-core',
        showJumpBadges: false,
        onSelectProject: () => {},
        onNewProject: () => {},
      }),
    )

    // Local project appears BEFORE remote host groups.
    const localIdx = html.indexOf('data-sidebar-project="vela-core"')
    const mbpHeaderIdx = html.indexOf('data-sidebar-remote-host="mbp"')
    const remoteIdx = html.indexOf('data-sidebar-project="@mbp/vela-core"')
    expect(localIdx).toBeGreaterThan(-1)
    expect(mbpHeaderIdx).toBeGreaterThan(localIdx)
    expect(remoteIdx).toBeGreaterThan(mbpHeaderIdx)

    // Status dots and hover + buttons per remote host.
    expect(html).toContain('data-remote-host-dot="connected"')
    expect(html).toContain('data-remote-host-dot="reconnecting"')
    expect(html).toContain('data-remote-host-dot="auth_required"')
    expect(html).toContain('data-sidebar-new-remote-project="mbp"')
    expect(html).toContain('data-sidebar-new-remote-project="linux-box"')
    expect(html).toContain('data-project-status-mark="thinking"')
    expect(html).toContain('data-project-status-mark="blocked"')
    expect(html).toContain('data-status-mark="thinking"')
    expect(html).toContain('data-status-mark="blocked"')
    expect(html).toContain('1 waiting on you')
    expect(html).not.toContain('data-project-working-dot=')
    expect(html).not.toContain('data-project-waiting-badge=')
    expect(html).toContain('Auth required')
    expect(html).toContain('Reconnecting…')

    // Collapsing a remote host aggregates Pack A StatusMark directly on the host sub-header.
    const prevStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    )
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) =>
          key === 'vela:projects-sidebar-hosts-collapsed'
            ? JSON.stringify({ mbp: true })
            : null,
        setItem: () => {},
      },
    })
    const collapsedHtml = renderToStaticMarkup(
      createElement(SidebarProjects, {
        current: 'project:vela-core',
        showJumpBadges: false,
        onSelectProject: () => {},
        onNewProject: () => {},
      }),
    )
    if (prevStorage) {
      Object.defineProperty(globalThis, 'localStorage', prevStorage)
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage')
    }
    expect(collapsedHtml).toContain(
      'data-sidebar-remote-host-toggle="mbp" data-remote-host-status-mark="blocked"',
    )
    expect(collapsedHtml).not.toContain('data-remote-host-waiting-badge=')

    // Host refresh error surfaces inline error + Retry button instead of misleading "No projects yet".
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        projects: {
          listProjects: async () => {
            throw new Error('Bridge RPC timed out')
          },
          onEvent: () => () => {},
        } as unknown as ProjectsBridge,
      },
    }
    await refreshRemoteHostProjects('mbp')
    delete (globalThis as { window?: unknown }).window
    const errSidebarHtml = renderToStaticMarkup(
      createElement(SidebarProjects, {
        current: 'project:@mbp/vela-core',
        showJumpBadges: false,
        onSelectProject: () => {},
        onNewProject: () => {},
      }),
    )
    expect(errSidebarHtml).toContain('data-sidebar-remote-host-error="mbp"')
    expect(errSidebarHtml).toContain('data-sidebar-remote-host-retry="mbp"')
    expect(errSidebarHtml).toContain('Bridge RPC timed out')

    const errStripHtml = renderToStaticMarkup(
      createElement(RemoteHostStrip, {
        host: makeHost('mbp'),
        refreshError: 'Bridge RPC timed out',
        onRetryRefresh: async () => {},
      }),
    )
    expect(errStripHtml).toContain('data-remote-host-strip="projects_error"')
    expect(errStripHtml).toContain('Bridge RPC timed out')
    expect(errStripHtml).toContain('data-remote-host-retry="mbp"')
  })
})

describe('Workspace host chip, disconnect read-only strip, and honest remote action guards', () => {
  test('renders monospace host chip and read-only disconnect strip on offline remote project while preserving cached messages', async () => {
    const remoteProj = makeProject('vela-core', {
      name: 'Remote Core',
      hostId: 'mbp',
      hostName: 'MacBook Pro',
    })
    applyProjectsBridgeEvent({
      type: 'project_created',
      hostId: 'mbp',
      project: remoteProj,
    })
    applyProjectMessageEvent({
      type: 'project_message_appended',
      hostId: 'mbp',
      projectSlug: 'vela-core',
      target: 'channel',
      message: makeMessage('m-cached', 'vela-core', 'Cached architecture plan'),
    })
    applyRemoteHostsEvent({
      type: 'hosts_updated',
      hosts: [
        makeHost('mbp', {
          name: 'MacBook Pro',
          status: {
            state: 'disconnected',
            latencyMs: null,
            lastConnectedAt: 1000,
          },
        }),
      ],
    })

    const html = renderToStaticMarkup(
      createElement(ProjectWorkspacePage, {
        slug: '@mbp/vela-core',
        sidebarCollapsed: false,
        isMac: true,
        onOpenRemoteHostsSettings: () => {},
      }),
    )

    expect(html).toContain('data-project-host-chip="mbp"')
    expect(html).toContain('MacBook Pro')
    expect(html).toContain('data-remote-host-strip="disconnected"')
    expect(html).toContain('data-remote-host-retry="mbp"')
    expect(html).toContain('data-remote-host-open-settings="mbp"')
    expect(html).toContain('Cached architecture plan')
    // Composer textarea is disabled in read-only offline mode.
    expect(html).toMatch(
      /<textarea[^>]*disabled=""[^>]*data-project-msg-input="channel:@mbp\/vela-core"/,
    )

    // Bilingual zh-Hans rendering of auth_required strip.
    applyLocalePreference('zh-Hans', undefined, false)
    const zhStrip = renderToStaticMarkup(
      createElement(RemoteHostStrip, {
        host: makeHost('mbp', {
          name: 'MacBook Pro',
          status: {
            state: 'auth_required',
            latencyMs: null,
            lastConnectedAt: 1000,
          },
        }),
        onOpenSettings: () => {},
      }),
    )
    expect(zhStrip).toContain('需要重新认证')
    expect(zhStrip).toContain('打开设置')
    expect(zhStrip).not.toContain('projects.remote.')

    // Offline ThreadDrilldown & ThreadFullscreenDialog preserve cached thread messages and disable mutating controls.
    applyLocalePreference('en', undefined, false)
    const remoteThread = makeThread('th-cached', {
      title: 'Cached Remote Thread',
      status: 'working',
      terminalAddress: 'bridge:mbp:t-1',
    })
    applyProjectMessageEvent({
      type: 'project_message_appended',
      hostId: 'mbp',
      projectSlug: 'vela-core',
      target: 'th-cached',
      message: makeMessage(
        'm-th-cached',
        'vela-core',
        'Cached thread update',
        'th-cached',
      ),
    })

    const offlineDrillHtml = renderToStaticMarkup(
      createElement(ThreadDrilldown, {
        projectSlug: '@mbp/vela-core',
        isRemoteProject: true,
        isRemoteOffline: true,
        thread: remoteThread,
        todoSummary: null,
        fullscreenOpen: false,
        onBack: () => {},
        onCloseOverview: () => {},
        onOpenFullscreen: () => {},
      }),
    )
    expect(offlineDrillHtml).toContain('Cached thread update')
    expect(offlineDrillHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-thread-pin-btn="th-cached"/,
    )
    expect(offlineDrillHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-thread-resolve-btn="th-cached"/,
    )
    expect(offlineDrillHtml).toMatch(
      /<textarea[^>]*disabled=""[^>]*data-project-msg-input="thread:th-cached"/,
    )

    const offlineFullscreenHtml = renderToStaticMarkup(
      createElement(ThreadFullscreenDialog, {
        projectSlug: '@mbp/vela-core',
        isRemoteProject: true,
        isRemoteOffline: true,
        thread: remoteThread,
        isMac: true,
        onClose: () => {},
      }),
    )
    expect(offlineFullscreenHtml).toContain('Cached thread update')
    expect(offlineFullscreenHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-fullscreen-resolve-btn="th-cached"/,
    )
    expect(offlineFullscreenHtml).toMatch(
      /<textarea[^>]*disabled=""[^>]*data-project-msg-input="fullscreen:th-cached"/,
    )
  })

  test('hides local-only Finder, Delete, Link folder, and cross-host Move to Project controls on remote projects', async () => {
    const localProj = makeProject('local-app', { name: 'Local App' })
    const remoteProj = makeProject('remote-app', {
      name: 'Remote App',
      hostId: 'mbp',
      hostName: 'MacBook Pro',
    })

    // 1. ProjectSettingsGeneralTab omits Delete on remote projects, keeps Archive.
    const localGenHtml = renderToStaticMarkup(
      createElement(ProjectSettingsGeneralTab, {
        project: localProj,
        p2pGrants: [],
        projectNameBySlug: new Map(),
        onRequestDelete: () => {},
        onArchived: () => {},
      }),
    )
    const remoteGenHtml = renderToStaticMarkup(
      createElement(ProjectSettingsGeneralTab, {
        project: remoteProj,
        p2pGrants: [],
        projectNameBySlug: new Map(),
        onRequestDelete: () => {},
        onArchived: () => {},
      }),
    )
    expect(localGenHtml).toContain('data-settings-delete-btn="true"')
    expect(remoteGenHtml).not.toContain('data-settings-delete-btn="true"')
    expect(remoteGenHtml).toContain('data-settings-archive-btn="true"')

    // 2. ProjectSettingsReposTab renders remote host label instead of "local".
    const remoteReposHtml = renderToStaticMarkup(
      createElement(ProjectSettingsReposTab, {
        project: remoteProj,
        machines: [
          {
            name: 'devbox',
            status: 'connected',
            host: '100.64.0.2',
            target: null,
          },
        ],
      }),
    )
    expect(remoteReposHtml).toContain('MacBook Pro')
    expect(remoteReposHtml).not.toContain(
      'data-settings-repo-choose-folder="true"',
    )

    // 3. NewProjectForm hides chooseFolder and displays host pill when targeting a remote host.
    applyRemoteHostsEvent({
      type: 'hosts_updated',
      hosts: [makeHost('mbp', { name: 'MacBook Pro' })],
    })
    const localNewHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(NewProjectForm, {
          open: true,
          onOpenChange: () => {},
          onCreated: () => {},
        }),
      ),
    )
    const remoteNewHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(NewProjectForm, {
          open: true,
          targetHostId: 'mbp',
          onOpenChange: () => {},
          onCreated: () => {},
        }),
      ),
    )
    expect(localNewHtml).toContain('data-new-project-choose-folder="true"')
    expect(remoteNewHtml).toContain('data-new-project-host-pill="mbp"')
    expect(remoteNewHtml).not.toContain('data-new-project-choose-folder="true"')

    // 4. MoveToProjectList only offers same-host (local) projects for local terminals.
    const moveHtml = renderToStaticMarkup(
      createElement(MoveToProjectList, {
        terminal: makeTerminal('t-local-1'),
        terminalTitle: 'Standalone Agent',
        projects: [localProj, remoteProj],
        onClose: () => {},
        onAdopted: () => {},
      }),
    )
    expect(moveHtml).toContain('data-move-to-project-option="local-app"')
    expect(moveHtml).not.toContain('@mbp/remote-app')

    // 5. OverviewLibraryTab + LibraryTreeRows + LibraryPreviewDialog gate Finder/drag/linkFolder on remote.
    const remoteLibHtml = renderToStaticMarkup(
      createElement(OverviewLibraryTab, {
        project: remoteProj,
        threads: [],
        onOpenThread: () => {},
      }),
    )
    expect(remoteLibHtml).toContain('data-library-remote-file-input="true"')
    expect(remoteLibHtml).not.toContain('data-library-action="link-folder"')

    const linkedNode: LibraryNode = {
      path: '@linked/lk-1',
      name: 'docs',
      kind: 'linked_folder',
      sizeBytes: 0,
      updatedAt: 1000,
      linkedFolderId: 'lk-1',
      linkedHostPath: '/Users/remote/docs',
    }
    const fileNode: LibraryNode = {
      path: 'report.md',
      name: 'report.md',
      kind: 'file',
      sizeBytes: 120,
      updatedAt: 1000,
      fileCategory: 'markdown',
    }
    const remoteRowsHtml = renderToStaticMarkup(
      createElement(LibraryTreeRows, {
        nodes: [linkedNode, fileNode],
        rootPath: '/Users/remote/.vela/projects/remote-app/library',
        isRemote: true,
        threads: [],
        expandedPaths: {},
        rowMenuPath: '@linked/lk-1',
        rowMenuRef: createRef<HTMLDivElement>(),
        onToggleFolder: () => {},
        onPreviewFile: () => {},
        onToggleRowMenu: () => {},
        onOpenThread: () => {},
        onRevealNode: () => {},
        onRemoveNode: () => {},
      }),
    )
    expect(remoteRowsHtml).not.toContain('draggable="true"')
    expect(remoteRowsHtml).not.toContain('Reveal in Finder')
    expect(remoteRowsHtml).not.toContain(
      'data-library-menu-remove="@linked/lk-1"',
    )

    // 6. openAttachedOutput blocks local revealPath on remote project file outputs.
    let revealed = false
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        revealPath: async () => {
          revealed = true
        },
      },
    }
    const fileErr = await openAttachedOutput(
      { kind: 'file', label: 'log.txt', pathOrUrl: '/Users/remote/log.txt' },
      {
        isRemote: true,
        invalidUrlMessage: 'invalid url',
        remoteFileUnavailableMessage: 'Remote Finder reveal unavailable',
      },
    )
    delete (globalThis as { window?: unknown }).window
    expect(fileErr).toBe('Remote Finder reveal unavailable')
    expect(revealed).toBe(false)

    // 7. LibraryPreviewDialog without onReveal (remote) omits Finder prompt.
    const previewHtml = renderToStaticMarkup(
      createElement(LibraryPreviewDialog, {
        projectSlug: '@mbp/remote-app',
        node: fileNode,
        threads: [],
        onClose: () => {},
        onOpenThread: () => {},
      }),
    )
    expect(previewHtml).toContain('data-library-preview-dialog="report.md"')
  })

  test('hides Open in Herdr for bridge:* terminals across topbar, menu, context menu, and Command Palette', () => {
    const bridgeTerm = makeTerminal('bridge:mbp:t-9', {
      title: 'Remote Worker',
    })
    const localTerm = makeTerminal('t-9', { title: 'Local Worker' })

    const bridgeMenuHtml = renderToStaticMarkup(
      createElement(HerdrTopbarMenu, {
        terminalAddress: bridgeTerm.address,
        herdrAppAvailable: true,
        showModeSwitch: true,
        isMac: true,
        onOpenInHerdr: () => {},
        onToggleViewMode: () => {},
        onCopyAddress: () => {},
      }),
    )
    expect(bridgeMenuHtml).not.toContain('Open in Herdr')

    const topbarHtml = renderToStaticMarkup(
      createElement(HerdrTopbar, {
        terminal: bridgeTerm,
        title: 'Remote Worker',
        subtitle: '~/code/vela',
        cwd: '/Users/remote/code/vela',
        isGuiChat: true,
        viewMode: 'chat',
        effectiveDrawer: null,
        herdrAppAvailable: true,
        sidebarCollapsed: false,
        isMac: true,
        onChangeViewMode: () => {},
        onToggleViewMode: () => {},
        onToggleDrawer: () => {},
        onOpenInHerdr: () => {},
        onCopyAddress: () => {},
        onRename: () => {},
      }),
    )
    expect(topbarHtml).not.toContain('Open in Herdr')

    const snap = makeHerdrSnapshot({
      terminals: [bridgeTerm, localTerm],
      herdrAppAvailable: true,
    })
    const commonPaletteOpts = {
      locale: 'en' as const,
      herdrSnapshot: snap,
      sidebarCollapsed: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      openAgentInHerdr: () => {},
      newSession: () => {},
      openNewProject: () => {},
      goHome: () => {},
      goRoutines: () => {},
      goMemory: () => {},
      toggleSidebar: () => {},
      openGeneralSettings: () => {},
      openSettingsSection: () => {},
      setTheme: () => {},
    }
    const bridgePalette = buildAppPaletteItems({
      ...commonPaletteOpts,
      activeAgent: bridgeTerm,
    })
    const localPalette = buildAppPaletteItems({
      ...commonPaletteOpts,
      activeAgent: localTerm,
    })
    expect(bridgePalette.some((i) => i.id === 'cmd:open-in-herdr')).toBe(false)
    expect(localPalette.some((i) => i.id === 'cmd:open-in-herdr')).toBe(true)

    const menuItems = buildHerdrAgentContextMenuItems({
      herdrAppAvailable: false,
      pinned: false,
      isMuted: false,
      canMarkUnread: false,
    })
    expect(
      menuItems.some((item) => 'id' in item && item.id === 'open-herdr'),
    ).toBe(false)
  })
})

describe('Cross-host Home & Command Palette aggregation', () => {
  test('aggregates Waiting threads, pending Proposals, and pending P2P across local + connected remotes with host badges and @host/slug jumps', async () => {
    const localProj = makeProject('vela-core', { name: 'Local Core' })
    const remoteProj = makeProject('vela-core', {
      name: 'Remote Core',
      hostId: 'mbp',
      hostName: 'MacBook Pro',
    })
    const offlineProj = makeProject('offline-proj', {
      name: 'Offline Proj',
      hostId: 'studio',
      hostName: 'Mac Studio',
    })

    const localWaiting = makeThread('th-l1', {
      title: 'Fix local bug',
      status: 'waiting_human',
      terminalAddress: 't-l1',
    })
    const remoteWaiting = makeThread('th-r1', {
      title: 'Review remote PR',
      status: 'waiting_human',
      terminalAddress: 'bridge:mbp:t-r1',
    })
    const remoteProposal: ProjectThreadProposal = {
      id: 'prop-r1',
      projectSlug: 'vela-core',
      summary: 'Split backend slices',
      status: 'pending',
      items: [{ id: 'item-1', title: 'Add router tests', status: 'pending' }],
      createdAt: Date.UTC(2026, 11, 29, 12, 10, 0),
      updatedAt: Date.UTC(2026, 11, 29, 12, 10, 0),
    }
    const remoteP2P: P2PApprovalRequest = {
      id: 'p2p-r1',
      fromProjectSlug: 'vela-core',
      toProjectSlug: 'vela-web',
      mode: 'ask',
      body: 'Ready to sync API types?',
      correlationId: 'corr-1',
      hop: 1,
      status: 'pending',
      createdAt: Date.UTC(2026, 11, 29, 12, 12, 0),
    }
    const offlineWaiting = makeThread('th-off', {
      title: 'Stale offline thread',
      status: 'waiting_human',
      terminalAddress: 'bridge:studio:t-off',
    })

    const projectsBridge = {
      listProjects: async () => [localProj, remoteProj, offlineProj],
      info: async (params: { projectSlug: string; hostId?: string }) => {
        if (params.hostId === 'mbp') {
          return {
            project: remoteProj,
            instructions: '',
            threads: [remoteWaiting],
            pendingProposals: [remoteProposal],
            pendingP2PApprovals: [remoteP2P],
            p2pGrants: [],
          }
        }
        if (params.hostId === 'studio') {
          return {
            project: offlineProj,
            instructions: '',
            threads: [offlineWaiting],
            pendingProposals: [],
            pendingP2PApprovals: [],
            p2pGrants: [],
          }
        }
        return {
          project: localProj,
          instructions: '',
          threads: [localWaiting],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge
    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: projectsBridge },
    }

    await refreshProjectsList()
    delete (globalThis as { window?: unknown }).window
    applyRemoteHostsEvent({
      type: 'hosts_updated',
      hosts: [
        makeHost('mbp', {
          name: 'MacBook Pro',
          status: { state: 'connected', latencyMs: 14, lastConnectedAt: 10 },
        }),
        makeHost('studio', {
          name: 'Mac Studio',
          status: {
            state: 'disconnected',
            latencyMs: null,
            lastConnectedAt: 1,
          },
        }),
      ],
    })

    function HomeNeedsHarness() {
      const data = useHomeProjects(true, makeHerdrSnapshot())
      return createElement(
        'ul',
        null,
        createElement(HomeProjectsNeedsItems, {
          waitingThreads: data.waitingThreads,
          pendingProposals: data.pendingProposals,
          pendingP2P: data.pendingP2P,
          projectNameByKey: data.projectNameByKey,
          onOpenProject: () => {},
        }),
      )
    }

    const homeHtml = renderToStaticMarkup(createElement(HomeNeedsHarness))

    // Local + connected remote Waiting threads, pending Proposal, and pending P2P all appear.
    expect(homeHtml).toContain('data-home-project-waiting="vela-core:th-l1"')
    expect(homeHtml).toContain(
      'data-home-project-waiting="@mbp/vela-core:th-r1"',
    )
    expect(homeHtml).toContain(
      'data-home-project-proposal="@mbp/vela-core:prop-r1"',
    )
    expect(homeHtml).toContain('data-home-p2p-approval="p2p-r1"')
    expect(homeHtml).toContain('data-home-host-badge="mbp"')
    expect(homeHtml).toContain('MacBook Pro')
    // Disconnected remote host is excluded from live Home Needs you cards.
    expect(homeHtml).not.toContain('Stale offline thread')

    // Command Palette indexes both same-slug local and remote projects & threads with host subtitle.
    const opened: Array<{ key: string; threadId?: string }> = []
    const palette = buildProjectsPaletteItems({
      locale: 'en',
      ctx: {
        enabled: true,
        projects: [localProj, remoteProj],
        activeSlug: '@mbp/vela-core',
        openProject: (key, threadId) => opened.push({ key, threadId }),
        openProjectSettings: () => {},
        handoffProjectMain: () => {},
      },
    })

    const localItem = palette.projectItems.find(
      (item) => item.id === 'project:vela-core',
    )
    const remoteItem = palette.projectItems.find(
      (item) => item.id === 'project:@mbp/vela-core',
    )
    expect(localItem).toBeDefined()
    expect(remoteItem).toBeDefined()
    expect(remoteItem?.detail).toContain('MacBook Pro')
    expect(remoteItem?.keywords).toContain('mbp')

    const remoteThreadItem = palette.threadItems.find(
      (item) => item.id === 'project-thread:@mbp/vela-core:th-r1',
    )
    expect(remoteThreadItem).toBeDefined()
    expect(remoteThreadItem?.detail).toContain('MacBook Pro')

    remoteItem?.onSelect()
    remoteThreadItem?.onSelect()
    expect(opened).toEqual([
      { key: '@mbp/vela-core', threadId: undefined },
      { key: '@mbp/vela-core', threadId: 'th-r1' },
    ])
  })

  test('treats bridge:<hostId>:t1 (machine: null) as non-local across conversation source, artifact hooks, and Open Artifacts broker', async () => {
    expect(isRemoteHerdrAddress('bridge:macb:t1')).toBe(true)
    expect(isRemoteHerdrAddress('sshbox/t1')).toBe(true)
    expect(isRemoteHerdrAddress('t1')).toBe(false)
    expect(
      await readHerdrOpenArtifactContextPrefix('bridge:macb:t1', '/repo'),
    ).toBeUndefined()
    expect(
      await prependHerdrOpenArtifactContext('bridge:macb:t1', '/repo', 'hi'),
    ).toBe('hi')

    // useHerdrConversationSource marks bridge:<hostId>:t1 (machine: null) non-local
    // for both HerdrFileCards (isLocalWorkspace) and HerdrAttachmentUserTurn (isLocal).
    const probeSource = (address: string) => {
      let isLocalWorkspace: boolean | undefined
      let attachmentIsLocal: boolean | undefined
      const terminal: HerdrTerminal = {
        address,
        machine: null,
        engine: 'claude',
        name: 'main',
        title: 'Main',
        labels: { 'vela.project': 'vela-core' },
        argv: ['claude'],
        cwd: '/remote/repo',
        state: 'live',
        created_ms: 1,
        finished_ms: null,
        pid: 100,
        parent: null,
        cols: 120,
        rows: 40,
        keep: true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 1,
      }
      function Harness() {
        const source = useHerdrConversationSource({
          terminal,
          title: 'Main',
          state: {
            terminal: address,
            binding: { kind: 'file', engine: 'claude', sessionId: 's1' },
            messages: [
              {
                id: 'u1',
                role: 'user',
                text: '/tmp/herdr-core/default/files/t1/report.md\n\nPlease review',
                createdAt: 1,
              },
            ],
            hasEarlier: false,
            error: null,
          },
          loading: false,
          revalidating: false,
          loadingEarlier: false,
          loadEarlierError: null,
          silentSyncSeq: 0,
          silentSyncBumped: false,
          onLoadEarlier: () => {},
        })
        isLocalWorkspace = source.herdr.isLocalWorkspace
        const firstTurn = source.turns[0]
        const rendered = firstTurn
          ? source.renderSpecialTurn?.(firstTurn, 0)
          : null
        if (rendered && typeof rendered === 'object' && 'props' in rendered) {
          attachmentIsLocal = (rendered.props as { isLocal?: boolean }).isLocal
        }
        return createElement('div', null, rendered)
      }
      const turnHtml = renderToStaticMarkup(createElement(Harness))
      return { isLocalWorkspace, attachmentIsLocal, turnHtml }
    }

    const remoteProbe = probeSource('bridge:macb:t1')
    expect(remoteProbe.isLocalWorkspace).toBe(false)
    expect(remoteProbe.attachmentIsLocal).toBe(false)
    expect(remoteProbe.turnHtml).toContain('data-herdr-attachment-chip="true"')

    const localProbe = probeSource('t1')
    expect(localProbe.isLocalWorkspace).toBe(true)
    expect(localProbe.attachmentIsLocal).toBe(true)
    expect(localProbe.turnHtml).toContain('data-herdr-attachment-chip="true"')

    // OpenArtifactsNativeBroker ignores bridge:<hostId>:t1 even when machine is null.
    let attachCalls = 0
    const broker = new OpenArtifactsNativeBroker({
      daemonUrl: () => 'http://127.0.0.1:4444',
      allowRemote: async () => false,
      wakeTarget: async () => ({ delivered: false, reason: 'unavailable' }),
      log: () => {},
    })
    try {
      await broker.attach(
        {
          session: 'herdr:bridge:macb:t1',
          workspace: '/remote/repo',
          nativeBinding: { harness: 'vela', sessionId: 'vela:s1' },
        },
        { title: 'Main', status: 'idle' },
        {
          connected: true,
          attach: async () => {
            attachCalls += 1
          },
        } as unknown as Parameters<OpenArtifactsNativeBroker['attach']>[2],
      )
      expect(attachCalls).toBe(0)
      expect(broker.resolveVelaHerdrAddress('vela:s1')).toBeNull()
    } finally {
      await broker.dispose()
    }
  })
})
