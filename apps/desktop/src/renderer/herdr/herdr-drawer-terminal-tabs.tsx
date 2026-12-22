/**
 * Multi-terminal sub-tab strip, space-terminal resolution, `+` new shell spawn,
 * safe `ConfirmDialog` close, and `⌘J` / `Ctrl+J` Chat ↔ Terminal toggle controller
 * for the Herdr main-stage Terminal mode and side-by-side Inspector drawer.
 */

import { Plus, Terminal as TerminalIcon, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  type HerdrConnectionState,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import {
  buildHerdrSidebarModel,
  type HerdrSidebarItem,
} from './herdr-sidebar-model.ts'
import { detectHerdrTerminalEngine, pathBasename } from './view-helpers.ts'

export type HerdrDrawerSpaceContext = {
  spaceTerminals: HerdrSidebarItem[]
  spaceName: string
  cwd?: string
  realSpaceId?: string
  machine: string | null
  connection: HerdrSnapshot['connection']
}

const AGENT_TAB_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
  pi: 'pi',
  vela: 'Vela',
}

function agentTabLabel(terminal: HerdrTerminal): {
  engine: string
  label: string
} {
  const detected = detectHerdrTerminalEngine(terminal) ?? 'agent'
  const normalized = normalizeHerdrEngine(detected) ?? detected.toLowerCase()
  const label = AGENT_TAB_LABELS[normalized] ?? agentDisplayName(detected)
  return { engine: detected, label }
}

/**
 * Derives the active session's workspace terminals and launch metadata via
 * `buildHerdrSidebarModel(snapshot)` so Machine → Space matching (including
 * spaceless cwd-matched dev servers/shells) stays 100% consistent with the sidebar.
 */
export function resolveHerdrSpaceContext(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): HerdrDrawerSpaceContext {
  const fallbackCwd = terminal.foreground?.cwd || terminal.cwd || undefined
  const fallbackName = pathBasename(fallbackCwd ?? '') || 'workspace'
  const fallback: HerdrDrawerSpaceContext = {
    spaceTerminals: [],
    spaceName: fallbackName,
    cwd: fallbackCwd,
    realSpaceId: undefined,
    machine: terminal.machine ?? null,
    connection: snapshot?.connection ?? 'connected',
  }
  if (!snapshot) return fallback

  const model = buildHerdrSidebarModel(snapshot)
  for (const machineGroup of model.machines) {
    for (const space of machineGroup.spaces) {
      const inItems = space.items.some(
        (item) => item.terminal.address === terminal.address,
      )
      const inTerminals = space.terminals.some(
        (item) => item.terminal.address === terminal.address,
      )
      if (!inItems && !inTerminals) continue
      const cwd = space.folder || fallbackCwd
      return {
        spaceTerminals: space.terminals.filter(
          (item) => item.terminal.address !== terminal.address,
        ),
        spaceName: space.name || pathBasename(cwd ?? '') || 'workspace',
        cwd,
        realSpaceId: space.realSpaceId,
        machine: machineGroup.machine ?? terminal.machine ?? null,
        connection: snapshot.connection,
      }
    }
  }
  return fallback
}

/**
 * Picks the smart initial terminal address for `⌘J`: prefers the last-active space
 * terminal if still alive, else the first space terminal (`nr dev` before `zsh`),
 * falling back to the current session's own Agent PTY when the space has no other terminals.
 */
export function pickSmartSpaceTerminalAddress(
  agentAddress: string,
  spaceTerminals: readonly HerdrSidebarItem[],
  lastActiveSpaceAddress: string | null,
): string {
  if (
    lastActiveSpaceAddress &&
    spaceTerminals.some(
      (item) => item.terminal.address === lastActiveSpaceAddress,
    )
  ) {
    return lastActiveSpaceAddress
  }
  if (spaceTerminals.length > 0) {
    return spaceTerminals[0]!.terminal.address
  }
  return agentAddress
}

/**
 * Resolves the effective terminal address mounted in the drawer, gracefully falling
 * back to Tab 1 (`agentAddress`) when a previously selected space terminal disappears
 * from the workspace terminal tabs (exited, killed, or promoted to an AI agent).
 */
export function resolveActiveDrawerTerminalAddress(
  agentAddress: string,
  requestedAddress: string | null,
  spaceTerminals: readonly HerdrSidebarItem[],
  pendingSpawnAddress?: string | null,
): string {
  if (!requestedAddress || requestedAddress === agentAddress) {
    return agentAddress
  }
  if (pendingSpawnAddress && requestedAddress === pendingSpawnAddress) {
    return requestedAddress
  }
  const inTabs = spaceTerminals.some(
    (item) => item.terminal.address === requestedAddress,
  )
  return inTabs ? requestedAddress : agentAddress
}

/** Formats the right-edge connection indicator label for every `HerdrConnectionState`. */
export function herdrDrawerConnectionLabel(
  connection: HerdrConnectionState,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  switch (connection) {
    case 'connected':
      return t('herdr.connection.connected')
    case 'unavailable':
      return t('herdr.connection.unavailable')
    case 'disabled':
      return t('herdr.connection.disabled')
    case 'disconnected':
      return t('herdr.connection.disconnected')
  }
}

/** Builds the `vela.herdr.run` payload for spawning a bare login shell in a workspace. */
export function buildNewSpaceShellInput(
  ctx: Pick<HerdrDrawerSpaceContext, 'machine' | 'cwd' | 'realSpaceId'>,
): HerdrRunInput {
  return {
    ...(ctx.machine ? { on: ctx.machine } : {}),
    ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
    ...(ctx.realSpaceId ? { spaceId: ctx.realSpaceId } : {}),
    argv: ['zsh'],
    keep: true,
  }
}

type PendingClose = {
  address: string
  title: string
  trigger: HTMLButtonElement
}

export function HerdrDrawerTerminalTabs({
  terminal,
  spaceContext,
  activeAddress,
  pendingSpawn,
  visible = true,
  onSelectAddress,
  onSpawnedTerminal,
  onKilledAddress,
}: {
  terminal: HerdrTerminal
  spaceContext: HerdrDrawerSpaceContext
  activeAddress: string
  pendingSpawn: { address: string; title: string } | null
  visible?: boolean
  onSelectAddress: (address: string) => void
  onSpawnedTerminal: (created: HerdrTerminal) => void
  onKilledAddress: (address: string) => void
}) {
  const { t } = useI18n()
  const [spawning, setSpawning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmClose, setConfirmClose] = useState<PendingClose | null>(null)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const spawningRef = useRef(false)
  const spawnSeqRef = useRef(0)
  const closeSeqRef = useRef(0)
  const tablistRef = useRef<HTMLDivElement>(null)

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    spawnSeqRef.current += 1
    closeSeqRef.current += 1
    spawningRef.current = false
    setError(null)
    setConfirmClose(null)
    setSpawning(false)
  }

  useEffect(() => {
    return () => {
      spawnSeqRef.current += 1
      closeSeqRef.current += 1
      spawningRef.current = false
    }
  }, [])

  const agent = agentTabLabel(terminal)
  const folderBase = pathBasename(spaceContext.cwd ?? '')
  const tabs: Array<{ address: string; title: string }> =
    spaceContext.spaceTerminals.map((item) => {
      const bareFolderFallback =
        item.kind === 'shell' &&
        !item.terminal.title.trim() &&
        !item.terminal.name?.trim() &&
        Boolean(folderBase) &&
        item.title === folderBase
      return {
        address: item.terminal.address,
        title: bareFolderFallback ? item.engineTag || 'shell' : item.title,
      }
    })
  if (
    pendingSpawn &&
    pendingSpawn.address !== terminal.address &&
    !tabs.some((tab) => tab.address === pendingSpawn.address)
  ) {
    tabs.push(pendingSpawn)
  }

  useEffect(() => {
    if (!visible) setConfirmClose(null)
  }, [visible])

  useEffect(() => {
    if (!visible) return
    void tabs.length
    const list = tablistRef.current
    if (!list || !activeAddress) return
    const activeTab = list.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]',
    )
    const scrollTarget =
      activeTab?.closest<HTMLElement>('[data-drawer-tab-item]') ?? activeTab
    if (typeof scrollTarget?.scrollIntoView === 'function') {
      scrollTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [activeAddress, tabs.length, visible])

  const handleSpawnShell = async () => {
    if (spawningRef.current || spaceContext.connection !== 'connected') return
    spawningRef.current = true
    const seq = ++spawnSeqRef.current
    setError(null)
    setSpawning(true)
    try {
      const created = await vela.herdr.run(
        buildNewSpaceShellInput(spaceContext),
      )
      if (spawnSeqRef.current === seq) {
        onSpawnedTerminal(created)
      }
    } catch (cause) {
      if (spawnSeqRef.current === seq) {
        setError(errorMessage(cause))
      }
    } finally {
      if (spawnSeqRef.current === seq) {
        spawningRef.current = false
        setSpawning(false)
      }
    }
  }

  const handleConfirmClose = async () => {
    if (!confirmClose) return
    const target = confirmClose
    const seq = ++closeSeqRef.current
    setConfirmClose(null)
    setError(null)
    try {
      await vela.herdr.kill(target.address)
      if (closeSeqRef.current === seq) {
        onKilledAddress(target.address)
      }
    } catch (cause) {
      if (closeSeqRef.current === seq) {
        setError(errorMessage(cause))
      }
    }
  }

  const isConnected = spaceContext.connection === 'connected'
  const statusLabel = herdrDrawerConnectionLabel(spaceContext.connection, t)

  return (
    <div className="flex flex-none flex-col border-b border-b-line bg-paper">
      <div className="flex items-center gap-1.5 h-[32px] px-2.5 min-w-0">
        <div
          ref={tablistRef}
          className="flex flex-1 items-center gap-1 min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label={t('herdr.terminalTabs.listAria')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeAddress === terminal.address}
            data-drawer-terminal-tab={terminal.address}
            className={cn(
              'inline-flex flex-none items-center gap-1.5 h-[24px] px-2 border-0 rounded-[var(--vela-radius-sm)] text-[11.5px] leading-none cursor-default select-none [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)]',
              activeAddress === terminal.address
                ? 'bg-nav-selected text-on-nav-selected font-medium'
                : 'bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
            )}
            onClick={() => onSelectAddress(terminal.address)}
          >
            <AgentIcon engine={agent.engine} size={12} />
            <span className="max-w-[120px] truncate">{agent.label}</span>
          </button>

          {tabs.map((tab) => {
            const selected = activeAddress === tab.address
            return (
              <div
                key={tab.address}
                data-drawer-tab-item="true"
                className={cn(
                  'group/ttab inline-flex flex-none items-center h-[24px] rounded-[var(--vela-radius-sm)] [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)]',
                  selected
                    ? 'bg-nav-selected text-on-nav-selected font-medium'
                    : 'bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-drawer-terminal-tab={tab.address}
                  title={tab.title}
                  className="inline-flex items-center gap-1.5 h-full pl-2 pr-1 border-0 bg-transparent text-inherit text-[11.5px] leading-none cursor-default select-none"
                  onClick={() => onSelectAddress(tab.address)}
                >
                  <TerminalIcon
                    size={11}
                    className="flex-none opacity-80"
                    aria-hidden="true"
                  />
                  <span className="max-w-[130px] truncate">{tab.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={t('herdr.terminalTabs.closeAria', {
                    title: tab.title,
                  })}
                  title={t('herdr.terminalTabs.closeAria', {
                    title: tab.title,
                  })}
                  className={cn(
                    'grid place-items-center size-[18px] mr-0.5 p-0 border-0 rounded-[4px] bg-transparent text-current cursor-default hover:bg-sidebar-selected focus-visible:opacity-100 [transition:opacity_120ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)]',
                    selected
                      ? 'opacity-70 hover:opacity-100'
                      : 'opacity-0 group-hover/ttab:opacity-70 hover:opacity-100',
                  )}
                  onClick={(event) => {
                    event.stopPropagation()
                    setConfirmClose({
                      address: tab.address,
                      title: tab.title,
                      trigger: event.currentTarget,
                    })
                  }}
                >
                  <X size={10.5} aria-hidden="true" />
                </button>
              </div>
            )
          })}
        </div>

        <button
          type="button"
          aria-label={t('herdr.terminalTabs.newAria')}
          title={t('herdr.terminalTabs.newTitle', {
            space: spaceContext.spaceName,
          })}
          disabled={spawning || !isConnected}
          className="grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted hover:bg-menu-hover hover:text-ink disabled:opacity-45"
          onClick={() => void handleSpawnShell()}
        >
          {spawning ? (
            <StatusMark state="loading" size={11} />
          ) : (
            <Plus size={12.5} aria-hidden="true" />
          )}
        </button>

        {!isConnected ? (
          <span
            className="flex flex-none items-center gap-1.5 pl-1.5 text-[11px] font-medium text-muted select-none"
            data-drawer-connection={spaceContext.connection}
          >
            <span
              className="size-[6px] flex-none rounded-[var(--vela-radius-round)] bg-subtle"
              aria-hidden="true"
            />
            <span className="whitespace-nowrap">{statusLabel}</span>
          </span>
        ) : null}
      </div>

      {error ? (
        <div
          className="flex items-center justify-between gap-2 px-3 py-1 border-t border-t-hairline text-[11px] text-accent-ink"
          role="alert"
        >
          <span className="truncate">{error}</span>
          <button
            type="button"
            className="flex-none border-0 bg-transparent p-0 text-[11px] font-medium text-muted hover:text-ink"
            onClick={() => setError(null)}
          >
            {t('herdr.terminalTabs.dismiss')}
          </button>
        </div>
      ) : null}

      {confirmClose ? (
        <ConfirmDialog
          title={t('herdr.terminalTabs.confirmCloseTitle')}
          description={t('herdr.terminalTabs.confirmCloseDesc', {
            title: confirmClose.title,
            address: confirmClose.address,
          })}
          trigger={confirmClose.trigger}
          onCancel={() => setConfirmClose(null)}
          onConfirm={() => void handleConfirmClose()}
        />
      ) : null}
    </div>
  )
}
