/**
 * Warm 520px dialog for launching a new local or remote agent through `herdr-core`.
 * Groups existing local and remote spaces into a single machine-scoped `Space` picker
 * (hiding `Machine` and `Folder` unless creating a new space with a custom folder) and
 * passes built-in engines or configured templates to `window.vela.herdr.run` (`keep: true`).
 * Codex automatically receives `--no-daemon` in `main/herdr/model.ts`.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { HerdrRunInput, HerdrSnapshot } from '../../shared/herdr.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/form-dialog-styles.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import {
  formatHerdrSpacePath,
  HerdrSpaceFolderFields,
} from './herdr-space-picker.tsx'
import {
  CUSTOM_SPACE_VALUE,
  collectNewAgentSpaces,
  LOCAL_MACHINE_VALUE,
  resolveInitialSpaceSelection,
} from './new-agent-spaces.ts'
import type { HerdrLaunchRequest } from './use-herdr-launch.ts'
import { useWorktreeBranches } from './use-worktree-branches.ts'
import { pathBasename } from './view-helpers.ts'
import { WorktreeLaunchCard } from './worktree-launch-controls.tsx'
import {
  loadWorktreeWorkspacePref,
  resolveDefaultWorktreeBaseRef,
  saveWorktreeWorkspacePref,
} from './worktree-prefs.ts'

export type NewAgentPrefill = {
  machine?: string | null
  cwd?: string
  spaceId?: string
  agent?: string
  firstMessage?: string
  worktree?: boolean
  worktreeBaseRef?: string
}

const TEMPLATE_PREFIX = 'template:'

export const BUILTIN_AGENTS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'claude', label: 'Claude Code (claude)' },
  { value: 'agy', label: 'Antigravity (agy)' },
  { value: 'codex', label: 'Codex (codex)' },
  { value: 'pi', label: 'pi' },
  { value: 'vela', label: 'Vela CLI (vela)' },
  { value: 'zsh', label: 'Terminal shell (zsh)' },
]

const ENGINE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'Claude',
  agy: 'Antigravity',
  codex: 'Codex',
  pi: 'pi',
  vela: 'Vela',
  zsh: 'Terminal',
}

/** Formats a friendly display label for a built-in engine or template selection. */
export function herdrEngineDisplayName(agent: string): string {
  const command = agent.startsWith(TEMPLATE_PREFIX)
    ? agent.slice(TEMPLATE_PREFIX.length)
    : agent
  return ENGINE_DISPLAY_NAMES[command] ?? (command.trim() || 'Agent')
}

const textareaClass =
  'box-border w-full min-h-[78px] resize-y py-[8px] px-[10px] border border-line rounded-control bg-paper text-ink text-[length:var(--vela-text-sm)] leading-[1.45] placeholder:text-subtle focus:outline-none focus:border-teal'
const bypassBoxClass =
  'flex flex-col gap-1 rounded-[var(--vela-radius-md)] bg-canvas px-2.5 py-2 shadow-[0_0_0_0.5px_var(--vela-hairline)]'
const bypassSwitchClass =
  'flex-row-reverse justify-between w-full [&_label]:text-[length:var(--vela-text-sm)] [&_label]:font-medium'
const bypassNoteClass =
  'm-0 text-muted text-[length:var(--vela-text-xs)] leading-[1.45]'
const bypassCodeClass = 'font-mono text-[11px] text-ink'

const DOUBLE_DASH_PROMPT_AGENTS = new Set(['claude', 'codex', 'pi'])
const BYPASS_PERMISSION_ENGINES = new Set(['claude', 'codex', 'agy', 'pi'])

/** Returns true only for built-in engines that support a launch-time permission bypass flag. */
export function supportsHerdrBypassPermissions(agent: string): boolean {
  return BYPASS_PERMISSION_ENGINES.has(agent)
}

function bypassPermissionsFlagFor(agent: string): string | null {
  if (agent === 'claude' || agent === 'agy') {
    return '--dangerously-skip-permissions'
  }
  if (agent === 'codex') {
    return '--dangerously-bypass-approvals-and-sandbox'
  }
  return null
}

export function buildHerdrRunInput({
  machine,
  agent,
  folder,
  name,
  firstMessage,
  spaceId,
  bypassPermissions,
  worktree,
  worktreeBaseRef,
}: {
  machine: string
  agent: string
  folder: string
  name: string
  firstMessage: string
  spaceId?: string
  bypassPermissions?: boolean
  worktree?: boolean
  worktreeBaseRef?: string
}): HerdrRunInput {
  const isTemplate = agent.startsWith(TEMPLATE_PREFIX)
  const command = isTemplate ? agent.slice(TEMPLATE_PREFIX.length) : agent
  const trimmedMsg = firstMessage.trim()
  let argv: string[]
  if (command === 'zsh' || !trimmedMsg) {
    argv = [command]
  } else if (isTemplate) {
    argv = [command, trimmedMsg]
  } else if (command === 'agy') {
    argv = ['agy', `--prompt-interactive=${trimmedMsg}`]
  } else if (DOUBLE_DASH_PROMPT_AGENTS.has(command)) {
    argv = [command, '--', trimmedMsg]
  } else if (command === 'vela') {
    argv =
      trimmedMsg.startsWith('-') && trimmedMsg.length > 1
        ? ['vela', '--', trimmedMsg]
        : ['vela', trimmedMsg]
  } else {
    argv = [command, trimmedMsg]
  }
  const trimmedFolder = folder.trim()
  const trimmedName = name.trim()
  const trimmedSpaceId = spaceId?.trim()
  return {
    argv,
    keep: true,
    ...(machine && machine !== LOCAL_MACHINE_VALUE ? { on: machine } : {}),
    ...(trimmedFolder ? { cwd: trimmedFolder } : {}),
    ...(trimmedName ? { name: trimmedName } : {}),
    ...(trimmedSpaceId && !trimmedSpaceId.startsWith('folder:')
      ? { spaceId: trimmedSpaceId }
      : {}),
    ...(supportsHerdrBypassPermissions(agent) && bypassPermissions !== undefined
      ? { bypassPermissions }
      : {}),
    ...(worktree ? { worktree: true } : {}),
    ...(worktree && worktreeBaseRef?.trim()
      ? { worktreeBaseRef: worktreeBaseRef.trim() }
      : {}),
  }
}

export function NewAgentDialog({
  open,
  snapshot,
  prefill,
  activeAgentAddress,
  homeDir,
  onOpenChange,
  onLaunch,
}: {
  open: boolean
  snapshot: HerdrSnapshot
  prefill?: NewAgentPrefill
  activeAgentAddress?: string
  homeDir?: string
  onOpenChange: (open: boolean) => void
  onLaunch: (request: HerdrLaunchRequest) => void
}) {
  const { t } = useI18n()
  const [selectedSpaceKey, setSelectedSpaceKey] = useState(CUSTOM_SPACE_VALUE)
  const [machine, setMachine] = useState(LOCAL_MACHINE_VALUE)
  const [agent, setAgent] = useState('claude')
  const [folder, setFolder] = useState('')
  const [name, setName] = useState('')
  const [firstMessage, setFirstMessage] = useState('')
  const [bypassPermissions, setBypassPermissions] = useState(false)
  const [worktree, setWorktree] = useState(false)
  const [worktreeBaseRef, setWorktreeBaseRef] = useState('')
  const [error, setError] = useState('')
  const submittedRef = useRef(false)
  const wasOpenRef = useRef(false)
  const lastPrefillRef = useRef<NewAgentPrefill | undefined>(undefined)
  const bypassTouchedRef = useRef(false)
  const bypassLoadedRef = useRef(false)

  const spaces = useMemo(
    () => (open ? collectNewAgentSpaces(snapshot, t) : []),
    [open, snapshot, t],
  )
  const latestRef = useRef({ snapshot, spaces, activeAgentAddress })
  latestRef.current = { snapshot, spaces, activeAgentAddress }

  useLayoutEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current && prefill === lastPrefillRef.current) return
    wasOpenRef.current = true
    lastPrefillRef.current = prefill
    submittedRef.current = false
    bypassTouchedRef.current = false
    bypassLoadedRef.current = false
    const {
      snapshot: latestSnapshot,
      spaces: latestSpaces,
      activeAgentAddress: latestActiveAddr,
    } = latestRef.current
    const initial = resolveInitialSpaceSelection({
      snapshot: latestSnapshot,
      spaces: latestSpaces,
      prefill,
      activeAgentAddress: latestActiveAddr,
    })
    setSelectedSpaceKey(initial.spaceKey)
    setMachine(initial.machine)
    setFolder(initial.folder)
    setAgent(prefill?.agent ?? 'claude')
    setName('')
    setFirstMessage(prefill?.firstMessage ?? '')
    setBypassPermissions(false)
    const initialMachineOrNull =
      initial.machine === LOCAL_MACHINE_VALUE ? null : initial.machine
    const savedPref = loadWorktreeWorkspacePref(
      initialMachineOrNull,
      initial.folder,
    )
    setWorktree(prefill?.worktree ?? savedPref?.enabled ?? false)
    setWorktreeBaseRef(prefill?.worktreeBaseRef ?? savedPref?.baseRef ?? '')
    setError('')
  }, [open, prefill])

  useEffect(() => {
    if (!open) return
    const getSettings = vela.herdr?.getSettings
    if (!getSettings) return
    let cancelled = false
    void getSettings().then(
      (settings) => {
        if (cancelled) return
        bypassLoadedRef.current = true
        if (!bypassTouchedRef.current) {
          setBypassPermissions(settings.bypassPermissionsByDefault)
        }
      },
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [open])

  const selectedSpace =
    selectedSpaceKey === CUSTOM_SPACE_VALUE
      ? undefined
      : spaces.find((item) => item.key === selectedSpaceKey)
  const effectiveSpaceKey = selectedSpace
    ? selectedSpace.key
    : CUSTOM_SPACE_VALUE
  const isCustomSpace = !selectedSpace
  const effectiveMachine = selectedSpace
    ? (selectedSpace.machine ?? LOCAL_MACHINE_VALUE)
    : machine

  const agentOptions = useMemo(() => {
    const validTemplates = snapshot.templates
      .filter((tpl) => !tpl.error && tpl.name.trim().length > 0)
      .map((tpl) => ({
        value: `${TEMPLATE_PREFIX}${tpl.name}`,
        label: tpl.description
          ? `${tpl.name} · ${tpl.description}`
          : t('herdr.newAgent.templateOption', { name: tpl.name }),
      }))
    return [
      ...BUILTIN_AGENTS.map((item) => ({
        value: item.value,
        label:
          item.value === 'zsh' ? t('herdr.newAgent.engine.zsh') : item.label,
        icon: <AgentIcon engine={item.value} size={14} />,
      })),
      ...validTemplates,
    ]
  }, [snapshot.templates, t])

  const isLocal = effectiveMachine === LOCAL_MACHINE_VALUE
  const effectiveMachineOrNull = isLocal ? null : effectiveMachine
  const effectiveFolder = selectedSpace ? (selectedSpace.folder ?? '') : folder
  const isShell = agent === 'zsh'
  const connected = snapshot.connection === 'connected'
  const showBypassControl = supportsHerdrBypassPermissions(agent)
  const bypassFlag = showBypassControl ? bypassPermissionsFlagFor(agent) : null

  const branchesState = useWorktreeBranches({
    enabled: open && worktree && effectiveFolder.trim().length > 0,
    machine: effectiveMachineOrNull,
    repoPath: effectiveFolder,
    debounceMs: isCustomSpace ? 220 : 0,
  })
  const worktreeBlocked = Boolean(
    worktree &&
      effectiveFolder.trim() &&
      (branchesState.isNotGitRepo || branchesState.loading),
  )
  const resolvedWorktreeBaseRef = useMemo(
    () => resolveDefaultWorktreeBaseRef(branchesState.result, worktreeBaseRef),
    [branchesState.result, worktreeBaseRef],
  )

  const spaceNote = useMemo(() => {
    if (!selectedSpace) return undefined
    const displayPath = formatHerdrSpacePath(
      selectedSpace.folder,
      selectedSpace.machine,
      homeDir,
    )
    const isRemote = selectedSpace.machine !== null
    if (selectedSpace.inHerdrDoc) {
      if (isRemote) {
        return displayPath
          ? t('herdr.newAgent.spaceNoteDocRemotePath', {
              machine: selectedSpace.machineLabel,
              path: displayPath,
            })
          : t('herdr.newAgent.spaceNoteDocRemote', {
              machine: selectedSpace.machineLabel,
            })
      }
      return displayPath
        ? t('herdr.newAgent.spaceNoteDocLocalPath', { path: displayPath })
        : t('herdr.newAgent.spaceNoteDocLocal')
    }
    if (isRemote) {
      return displayPath
        ? t('herdr.newAgent.spaceNoteFolderRemotePath', {
            machine: selectedSpace.machineLabel,
            path: displayPath,
          })
        : t('herdr.newAgent.spaceNoteFolderRemote', {
            machine: selectedSpace.machineLabel,
          })
    }
    return displayPath
      ? t('herdr.newAgent.spaceNoteFolderLocalPath', { path: displayPath })
      : t('herdr.newAgent.spaceNoteFolderLocal')
  }, [selectedSpace, homeDir, t])

  const syncWorktreePrefForTarget = (
    targetMachine: string,
    targetFolder: string,
  ) => {
    const saved = loadWorktreeWorkspacePref(
      targetMachine === LOCAL_MACHINE_VALUE ? null : targetMachine,
      targetFolder,
    )
    setWorktree(saved?.enabled ?? false)
    setWorktreeBaseRef(saved?.baseRef ?? '')
  }

  const handleSpaceChange = (nextKey: string) => {
    if (nextKey === CUSTOM_SPACE_VALUE) {
      if (!selectedSpace) {
        setSelectedSpaceKey(CUSTOM_SPACE_VALUE)
        return
      }
      setMachine(effectiveMachine)
      setFolder('')
      setSelectedSpaceKey(CUSTOM_SPACE_VALUE)
      syncWorktreePrefForTarget(effectiveMachine, '')
      return
    }
    const target = spaces.find((item) => item.key === nextKey)
    if (!target) return
    const nextMachine = target.machine ?? LOCAL_MACHINE_VALUE
    const nextFolder = target.folder ?? ''
    setSelectedSpaceKey(target.key)
    setMachine(nextMachine)
    setFolder(nextFolder)
    syncWorktreePrefForTarget(nextMachine, nextFolder)
  }

  const handleMachineChange = (nextMachine: string) => {
    setSelectedSpaceKey(CUSTOM_SPACE_VALUE)
    if (nextMachine === machine) return
    setMachine(nextMachine)
    setFolder('')
    syncWorktreePrefForTarget(nextMachine, '')
  }

  const handleFolderChange = (nextFolder: string) => {
    setSelectedSpaceKey(CUSTOM_SPACE_VALUE)
    setFolder(nextFolder)
    const saved = loadWorktreeWorkspacePref(
      effectiveMachine === LOCAL_MACHINE_VALUE ? null : effectiveMachine,
      nextFolder,
    )
    setWorktreeBaseRef(saved?.baseRef ?? '')
  }

  const handleChooseFolder = async () => {
    try {
      const picked = await vela.chooseFolder()
      if (picked) {
        setSelectedSpaceKey(CUSTOM_SPACE_VALUE)
        setFolder(picked)
        syncWorktreePrefForTarget(LOCAL_MACHINE_VALUE, picked)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const handleSubmit = () => {
    if (!open || !connected || worktreeBlocked || submittedRef.current) return
    submittedRef.current = true
    const trimmedFirstMessage = isShell ? '' : firstMessage.trim()
    const targetMachine = effectiveMachine
    const targetFolder = selectedSpace ? (selectedSpace.folder ?? '') : folder
    const targetSpaceId = selectedSpace?.realSpaceId
    const shouldSendBypass =
      supportsHerdrBypassPermissions(agent) &&
      (bypassTouchedRef.current || bypassLoadedRef.current)
    const trimmedFolder = targetFolder.trim()
    const trimmedName = name.trim()
    const targetMachineOrNull =
      targetMachine === LOCAL_MACHINE_VALUE ? null : targetMachine
    const useWorktree = Boolean(worktree && trimmedFolder)
    const effectiveBaseRef =
      useWorktree && resolvedWorktreeBaseRef !== 'HEAD'
        ? resolvedWorktreeBaseRef
        : undefined
    if (trimmedFolder) {
      saveWorktreeWorkspacePref(targetMachineOrNull, trimmedFolder, {
        enabled: useWorktree,
        ...(effectiveBaseRef ? { baseRef: effectiveBaseRef } : {}),
      })
    }
    const intent = {
      agent,
      machine: targetMachineOrNull,
      ...(trimmedFolder ? { folder: trimmedFolder } : {}),
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(trimmedFirstMessage ? { firstMessage: trimmedFirstMessage } : {}),
      ...(targetSpaceId && !targetSpaceId.startsWith('folder:')
        ? { spaceId: targetSpaceId }
        : {}),
      ...(shouldSendBypass ? { bypassPermissions } : {}),
      ...(useWorktree ? { worktree: true } : {}),
      ...(effectiveBaseRef ? { worktreeBaseRef: effectiveBaseRef } : {}),
    }
    const input = buildHerdrRunInput({
      machine: targetMachine,
      agent,
      folder: targetFolder,
      name,
      firstMessage: trimmedFirstMessage,
      ...(targetSpaceId ? { spaceId: targetSpaceId } : {}),
      ...(shouldSendBypass ? { bypassPermissions } : {}),
      ...(useWorktree ? { worktree: true } : {}),
      ...(effectiveBaseRef ? { worktreeBaseRef: effectiveBaseRef } : {}),
    })
    const engineLabel = herdrEngineDisplayName(agent)
    const title =
      trimmedName ||
      selectedSpace?.name ||
      (trimmedFolder ? pathBasename(trimmedFolder) : '') ||
      engineLabel
    // Close modal immediately on Frame 0 and transition into the staged startup view.
    onOpenChange(false)
    onLaunch({
      intent,
      input,
      engineLabel,
      title,
      cwd: trimmedFolder,
      machine: targetMachine === LOCAL_MACHINE_VALUE ? null : targetMachine,
      ...(trimmedFirstMessage ? { firstMessage: trimmedFirstMessage } : {}),
      isShell,
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('herdr.newAgent.title')}
        description={t('herdr.newAgent.description')}
        className="w-[min(520px,calc(100vw-32px))]"
      >
        <form
          className={formStyles.form}
          onSubmit={(event) => {
            event.preventDefault()
            handleSubmit()
          }}
        >
          <HerdrSpaceFolderFields
            idPrefix="new-agent"
            spaceLabel={t('herdr.newAgent.spaceLabel')}
            spaceNote={spaceNote}
            folderNote={
              isLocal
                ? t('herdr.newAgent.folderNoteLocal')
                : t('herdr.newAgent.folderNoteRemote')
            }
            includeSpaceBadges
            spaces={spaces}
            selectedSpace={selectedSpace}
            effectiveSpaceKey={effectiveSpaceKey}
            machine={machine}
            folder={folder}
            isLocal={isLocal}
            machines={snapshot.machines}
            homeDir={homeDir}
            onSpaceChange={handleSpaceChange}
            onMachineChange={handleMachineChange}
            onFolderChange={handleFolderChange}
            onChooseFolder={() => void handleChooseFolder()}
          />

          <Field
            label={t('herdr.newAgent.agentTemplateLabel')}
            htmlFor="new-agent-engine"
          >
            <Select
              id="new-agent-engine"
              label={t('herdr.newAgent.agentTemplateLabel')}
              value={agent}
              options={agentOptions}
              onChange={setAgent}
            />
          </Field>

          <WorktreeLaunchCard
            enabled={worktree}
            baseRef={resolvedWorktreeBaseRef}
            machine={effectiveMachineOrNull}
            folder={effectiveFolder}
            branchesState={branchesState}
            onEnabledChange={(next) => {
              setWorktree(next)
              if (effectiveFolder.trim()) {
                saveWorktreeWorkspacePref(
                  effectiveMachineOrNull,
                  effectiveFolder,
                  {
                    enabled: next,
                    ...(resolvedWorktreeBaseRef !== 'HEAD'
                      ? { baseRef: resolvedWorktreeBaseRef }
                      : {}),
                  },
                )
              }
            }}
            onBaseRefChange={(nextRef) => {
              setWorktreeBaseRef(nextRef)
              if (effectiveFolder.trim()) {
                saveWorktreeWorkspacePref(
                  effectiveMachineOrNull,
                  effectiveFolder,
                  {
                    enabled: worktree,
                    ...(nextRef !== 'HEAD' ? { baseRef: nextRef } : {}),
                  },
                )
              }
            }}
          />

          {showBypassControl ? (
            <div className={bypassBoxClass}>
              <Switch
                id="new-agent-bypass-permissions"
                className={bypassSwitchClass}
                label={t('herdr.newAgent.bypassPermissions')}
                checked={bypassPermissions}
                onCheckedChange={(checked) => {
                  bypassTouchedRef.current = true
                  setBypassPermissions(checked)
                }}
              />
              <p className={bypassNoteClass}>
                {bypassFlag ? (
                  <>
                    {t('herdr.newAgent.startsWithPrefix')}{' '}
                    <code className={bypassCodeClass}>{bypassFlag}</code>
                    {t('herdr.newAgent.startsWithSuffix')}
                  </>
                ) : (
                  t('herdr.newAgent.bypassPiNote')
                )}
              </p>
            </div>
          ) : null}

          <Field
            label={t('herdr.newAgent.nameLabel')}
            htmlFor="new-agent-name"
            note={t('herdr.newAgent.nameNote')}
          >
            <Input
              id="new-agent-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('herdr.newAgent.namePlaceholder')}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>

          {!isShell ? (
            <Field
              label={t('herdr.newAgent.firstMessageLabel')}
              htmlFor="new-agent-message"
              note={t('herdr.newAgent.firstMessageNote')}
            >
              <textarea
                id="new-agent-message"
                className={textareaClass}
                value={firstMessage}
                onChange={(event) => setFirstMessage(event.target.value)}
                placeholder={t('herdr.newAgent.firstMessagePlaceholder')}
              />
            </Field>
          ) : null}

          {error ? (
            <p className={formStyles.error} role="alert">
              {error}
            </p>
          ) : null}

          <footer className={formStyles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary">
                {t('common.action.cancel')}
              </Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              disabled={!connected || worktreeBlocked}
            >
              {t('herdr.newAgent.launchButton')}
            </Button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  )
}
