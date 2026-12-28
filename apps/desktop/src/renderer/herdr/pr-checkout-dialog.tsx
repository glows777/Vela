/**
 * Calm Mono dialog for one-click GitHub Pull Request checkout into a fresh
 * isolated Git worktree (local or remote SSH) and launching a Herdr agent there.
 * Accepts `#42`, `42`, GitHub PR URLs, or `gh pr checkout 42`.
 */

import { GitPullRequest, Loader2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  HerdrLookupWorktreePrInfo,
  HerdrLookupWorktreePrResult,
} from '../../shared/herdr-worktree.ts'
import {
  formatExpectedPrRepo,
  parsePrInput,
  prRefMatchesResolvedUrl,
} from '../../shared/pr-ref.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/form-dialog-styles.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import {
  formatHerdrSpacePath,
  HerdrSpaceFolderFields,
} from './herdr-space-picker.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import {
  BUILTIN_AGENTS,
  buildHerdrRunInput,
  herdrEngineDisplayName,
  supportsHerdrBypassPermissions,
} from './new-agent-dialog.tsx'
import {
  CUSTOM_SPACE_VALUE,
  collectNewAgentSpaces,
  LOCAL_MACHINE_VALUE,
  resolveInitialSpaceSelection,
} from './new-agent-spaces.ts'
import type { HerdrLaunchRequest } from './use-herdr-launch.ts'
import { recordWorktreeKnowledge } from './worktree-history.ts'

export type PrCheckoutPrefill = {
  machine?: string | null
  cwd?: string
  spaceId?: string
}

const LOOKUP_DEBOUNCE_MS = 280

function prStateTone(pr: HerdrLookupWorktreePrInfo): {
  labelKey:
    | 'herdr.prCheckout.stateOpen'
    | 'herdr.prCheckout.stateDraft'
    | 'herdr.prCheckout.stateMerged'
    | 'herdr.prCheckout.stateClosed'
  iconClass: string
  pillClass: string
} {
  if (pr.state === 'MERGED') {
    return {
      labelKey: 'herdr.prCheckout.stateMerged',
      iconClass: 'text-teal',
      pillClass: 'bg-fill-quiet text-teal',
    }
  }
  if (pr.state === 'CLOSED') {
    return {
      labelKey: 'herdr.prCheckout.stateClosed',
      iconClass: 'text-muted',
      pillClass: 'bg-fill-quiet text-muted',
    }
  }
  if (pr.isDraft) {
    return {
      labelKey: 'herdr.prCheckout.stateDraft',
      iconClass: 'text-muted',
      pillClass: 'bg-fill-quiet text-muted',
    }
  }
  return {
    labelKey: 'herdr.prCheckout.stateOpen',
    iconClass: 'text-live',
    pillClass: 'bg-live-soft text-live',
  }
}

function buildPrSessionTitle(
  prNumber: number,
  pr: HerdrLookupWorktreePrInfo | null,
): string {
  const title = pr?.title.trim()
  if (!title) return `PR #${prNumber}`
  const combined = `PR #${prNumber} · ${title}`
  return combined.length <= 64 ? combined : `${combined.slice(0, 61)}…`
}

export function PrCheckoutDialog({
  open,
  snapshot,
  prefill,
  activeAgentAddress,
  defaultAgent,
  bypassPermissionsByDefault,
  homeDir,
  onOpenChange,
  onLaunch,
}: {
  open: boolean
  snapshot: HerdrSnapshot
  prefill?: PrCheckoutPrefill
  activeAgentAddress?: string
  defaultAgent?: string
  bypassPermissionsByDefault?: boolean
  homeDir?: string
  onOpenChange: (open: boolean) => void
  onLaunch: (request: HerdrLaunchRequest) => void
}) {
  const { t } = useI18n()
  const refInputRef = useRef<HTMLInputElement>(null)
  const [selectedSpaceKey, setSelectedSpaceKey] = useState(CUSTOM_SPACE_VALUE)
  const [machine, setMachine] = useState(LOCAL_MACHINE_VALUE)
  const [folder, setFolder] = useState('')
  const [prInput, setPrInput] = useState('')
  const [agent, setAgent] = useState(defaultAgent || 'claude')
  const [lookupState, setLookupState] = useState<{
    key: string
    loading: boolean
    result: HerdrLookupWorktreePrResult | null
    error: string | null
  }>({ key: '', loading: false, result: null, error: null })
  const [checkingOut, setCheckingOut] = useState(false)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const wasOpenRef = useRef(false)
  const lookupSeqRef = useRef(0)

  const spaces = useMemo(
    () => (open ? collectNewAgentSpaces(snapshot, t) : []),
    [open, snapshot, t],
  )
  const latestRef = useRef({
    snapshot,
    spaces,
    prefill,
    activeAgentAddress,
    defaultAgent,
  })
  latestRef.current = {
    snapshot,
    spaces,
    prefill,
    activeAgentAddress,
    defaultAgent,
  }

  useLayoutEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    lookupSeqRef.current += 1
    const latest = latestRef.current
    const initial = resolveInitialSpaceSelection({
      snapshot: latest.snapshot,
      spaces: latest.spaces,
      prefill: latest.prefill,
      activeAgentAddress: latest.activeAgentAddress,
    })
    setSelectedSpaceKey(initial.spaceKey)
    setMachine(initial.machine)
    setFolder(initial.folder)
    setPrInput('')
    setAgent(
      latest.defaultAgent &&
        BUILTIN_AGENTS.some((item) => item.value === latest.defaultAgent)
        ? latest.defaultAgent
        : 'claude',
    )
    setLookupState({ key: '', loading: false, result: null, error: null })
    setCheckingOut(false)
    setCheckoutError(null)
  }, [open])

  const selectedSpace =
    selectedSpaceKey === CUSTOM_SPACE_VALUE
      ? undefined
      : spaces.find((item) => item.key === selectedSpaceKey)
  const effectiveSpaceKey = selectedSpace
    ? selectedSpace.key
    : CUSTOM_SPACE_VALUE
  const effectiveMachine = selectedSpace
    ? (selectedSpace.machine ?? LOCAL_MACHINE_VALUE)
    : machine
  const isLocal = effectiveMachine === LOCAL_MACHINE_VALUE
  const effectiveMachineOrNull = isLocal ? null : effectiveMachine
  const effectiveFolder = (
    selectedSpace ? (selectedSpace.folder ?? '') : folder
  ).trim()

  const parsedPr = useMemo(() => parsePrInput(prInput), [prInput])
  const expectedRepo = useMemo(() => formatExpectedPrRepo(parsedPr), [parsedPr])
  const lookupKey =
    open && parsedPr && effectiveFolder
      ? `${effectiveMachineOrNull ?? ''}::${effectiveFolder}::${parsedPr.number}::${expectedRepo ?? ''}`
      : ''

  useEffect(() => {
    if (!open || !lookupKey || !parsedPr || !effectiveFolder) {
      setLookupState({ key: '', loading: false, result: null, error: null })
      return
    }
    const lookupFn = getHerdrBridge()?.lookupWorktreePr
    if (!lookupFn) {
      setLookupState({
        key: lookupKey,
        loading: false,
        result: {
          available: false,
          reason: expectedRepo ? 'repo_mismatch' : 'gh_unavailable',
          pr: null,
        },
        error: null,
      })
      return
    }
    const seq = ++lookupSeqRef.current
    setLookupState((prev) => ({
      key: lookupKey,
      loading: true,
      result: prev.key === lookupKey ? prev.result : null,
      error: null,
    }))
    const timer = window.setTimeout(() => {
      void lookupFn({
        machine: effectiveMachineOrNull,
        repoPath: effectiveFolder,
        prNumber: parsedPr.number,
        ...(expectedRepo ? { expectedRepo } : {}),
      }).then(
        (result) => {
          if (lookupSeqRef.current !== seq) return
          setLookupState({
            key: lookupKey,
            loading: false,
            result,
            error: null,
          })
        },
        (cause) => {
          if (lookupSeqRef.current !== seq) return
          setLookupState({
            key: lookupKey,
            loading: false,
            result: null,
            error: errorMessage(cause),
          })
        },
      )
    }, LOOKUP_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
      lookupSeqRef.current += 1
    }
  }, [
    open,
    lookupKey,
    parsedPr,
    expectedRepo,
    effectiveFolder,
    effectiveMachineOrNull,
  ])

  const agentOptions = useMemo(
    () =>
      BUILTIN_AGENTS.map((item) => ({
        value: item.value,
        label:
          item.value === 'zsh' ? t('herdr.newAgent.engine.zsh') : item.label,
        icon: <AgentIcon engine={item.value} size={14} />,
      })),
    [t],
  )

  const currentLookup = lookupState.key === lookupKey ? lookupState : undefined
  const resolvedPr = currentLookup?.result?.available
    ? currentLookup.result.pr
    : null
  const resolvedRemoteName = currentLookup?.result?.remoteName
  const repoMismatch = Boolean(
    currentLookup?.result?.reason === 'repo_mismatch' ||
      (parsedPr &&
        resolvedPr &&
        !prRefMatchesResolvedUrl(parsedPr, resolvedPr.url)),
  )
  const fallbackDirectGit = Boolean(
    currentLookup &&
      !currentLookup.loading &&
      currentLookup.result &&
      !currentLookup.result.available &&
      (currentLookup.result.reason === 'gh_unavailable' ||
        currentLookup.result.reason === 'unauthenticated') &&
      (!expectedRepo || Boolean(resolvedRemoteName)),
  )
  const lookupBlockingError = (() => {
    if (repoMismatch) {
      if (parsedPr?.owner && parsedPr.repo) {
        return t('herdr.prCheckout.repoMismatch', {
          repo: `${parsedPr.owner}/${parsedPr.repo}`,
        })
      }
      return currentLookup?.result?.error || t('herdr.prCheckout.lookupFailed')
    }
    if (
      expectedRepo &&
      !resolvedRemoteName &&
      currentLookup &&
      !currentLookup.loading &&
      currentLookup.result &&
      !currentLookup.result.available &&
      (currentLookup.result.reason === 'gh_unavailable' ||
        currentLookup.result.reason === 'unauthenticated')
    ) {
      return t('herdr.prCheckout.repoMismatch', {
        repo:
          parsedPr?.owner && parsedPr.repo
            ? `${parsedPr.owner}/${parsedPr.repo}`
            : expectedRepo,
      })
    }
    if (currentLookup?.error) return currentLookup.error
    const res = currentLookup?.result
    if (!res || res.available || fallbackDirectGit) return null
    if (res.reason === 'not_found' && parsedPr) {
      return t('herdr.prCheckout.notFound', { number: parsedPr.number })
    }
    return res.error || t('herdr.prCheckout.lookupFailed')
  })()

  const connected = snapshot.connection === 'connected'
  const canSubmit = Boolean(
    open &&
      connected &&
      !checkingOut &&
      parsedPr &&
      effectiveFolder &&
      !currentLookup?.loading &&
      !lookupBlockingError &&
      (resolvedPr !== null || fallbackDirectGit),
  )

  const handleChooseFolder = async () => {
    try {
      const picked = await vela.chooseFolder()
      if (picked) {
        setSelectedSpaceKey(CUSTOM_SPACE_VALUE)
        setMachine(LOCAL_MACHINE_VALUE)
        setFolder(picked)
        setCheckoutError(null)
      }
    } catch (cause) {
      setCheckoutError(errorMessage(cause))
    }
  }

  const handleSubmit = async () => {
    if (!canSubmit || !parsedPr) return
    const checkoutFn = getHerdrBridge()?.checkoutPrWorktree
    if (!checkoutFn) {
      setCheckoutError(t('herdr.launch.bridgeUnavailable'))
      return
    }
    setCheckingOut(true)
    setCheckoutError(null)
    try {
      const checkoutExpectedRepo = resolvedPr?.url || expectedRepo
      const created = await checkoutFn({
        machine: effectiveMachineOrNull,
        repoPath: effectiveFolder,
        prNumber: parsedPr.number,
        ...(resolvedRemoteName ? { remoteName: resolvedRemoteName } : {}),
        ...(checkoutExpectedRepo ? { expectedRepo: checkoutExpectedRepo } : {}),
        ...(resolvedPr?.headRefName
          ? { headRefName: resolvedPr.headRefName }
          : {}),
        ...(resolvedPr?.baseRefName
          ? { baseRefName: resolvedPr.baseRefName }
          : {}),
      })
      recordWorktreeKnowledge(created.machine, created.worktreePath, true)
      const sessionTitle = buildPrSessionTitle(parsedPr.number, resolvedPr)
      const isShell = agent === 'zsh'
      const useBypass =
        supportsHerdrBypassPermissions(agent) &&
        bypassPermissionsByDefault !== undefined
          ? bypassPermissionsByDefault
          : undefined
      const targetSpaceId = selectedSpace?.realSpaceId
      const targetMachine =
        created.machine === null ? LOCAL_MACHINE_VALUE : created.machine
      const input = buildHerdrRunInput({
        machine: targetMachine,
        agent,
        folder: created.worktreePath,
        name: '',
        firstMessage: '',
        ...(targetSpaceId ? { spaceId: targetSpaceId } : {}),
        ...(useBypass !== undefined ? { bypassPermissions: useBypass } : {}),
        worktree: false,
      })
      const intent = {
        agent,
        machine: created.machine,
        folder: created.worktreePath,
        ...(targetSpaceId && !targetSpaceId.startsWith('folder:')
          ? { spaceId: targetSpaceId }
          : {}),
        ...(useBypass !== undefined ? { bypassPermissions: useBypass } : {}),
      }
      setCheckingOut(false)
      onOpenChange(false)
      onLaunch({
        intent,
        input,
        engineLabel: herdrEngineDisplayName(agent),
        title: sessionTitle,
        persistTitle: sessionTitle,
        cwd: created.worktreePath,
        machine: created.machine,
        isShell,
      })
    } catch (cause) {
      setCheckingOut(false)
      setCheckoutError(errorMessage(cause))
    }
  }

  const spacePathNote = selectedSpace
    ? formatHerdrSpacePath(selectedSpace.folder, selectedSpace.machine, homeDir)
    : undefined
  const trimmedInput = prInput.trim()
  const invalidPrFormat = trimmedInput.length > 0 && !parsedPr
  const tone = resolvedPr ? prStateTone(resolvedPr) : null

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!checkingOut) onOpenChange(next)
      }}
    >
      <DialogContent
        title={t('herdr.prCheckout.title')}
        description={t('herdr.prCheckout.description')}
        className="w-[min(500px,calc(100vw-32px))]"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          refInputRef.current?.focus()
        }}
      >
        <form
          className={formStyles.form}
          data-pr-checkout-dialog="true"
          onSubmit={(event) => {
            event.preventDefault()
            void handleSubmit()
          }}
        >
          <HerdrSpaceFolderFields
            idPrefix="checkout-pr"
            spaceLabel={t('herdr.prCheckout.repoLabel')}
            spaceNote={spacePathNote}
            spaces={spaces}
            selectedSpace={selectedSpace}
            effectiveSpaceKey={effectiveSpaceKey}
            machine={machine}
            folder={folder}
            isLocal={isLocal}
            machines={snapshot.machines}
            homeDir={homeDir}
            onSpaceChange={(nextKey) => {
              setCheckoutError(null)
              if (nextKey === CUSTOM_SPACE_VALUE) {
                setSelectedSpaceKey(CUSTOM_SPACE_VALUE)
                setMachine(effectiveMachine)
                setFolder('')
                return
              }
              const target = spaces.find((item) => item.key === nextKey)
              if (!target) return
              setSelectedSpaceKey(target.key)
              setMachine(target.machine ?? LOCAL_MACHINE_VALUE)
              setFolder(target.folder ?? '')
            }}
            onMachineChange={(nextMachine) => {
              setMachine(nextMachine)
              setFolder('')
              setCheckoutError(null)
            }}
            onFolderChange={(nextFolder) => {
              setFolder(nextFolder)
              setCheckoutError(null)
            }}
            onChooseFolder={() => void handleChooseFolder()}
          />

          <Field
            label={t('herdr.prCheckout.prLabel')}
            htmlFor="checkout-pr-ref"
            note={t('herdr.prCheckout.prHint')}
          >
            <Input
              ref={refInputRef}
              id="checkout-pr-ref"
              value={prInput}
              disabled={checkingOut}
              onChange={(event) => {
                setPrInput(event.target.value)
                setCheckoutError(null)
              }}
              placeholder={t('herdr.prCheckout.prPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              data-pr-checkout-input="true"
            />
          </Field>

          {invalidPrFormat ? (
            <p className="m-0 text-[length:var(--vela-text-xs)] text-muted">
              {t('herdr.prCheckout.invalidFormat')}
            </p>
          ) : currentLookup?.loading && parsedPr ? (
            <div
              className="flex items-center gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-3 py-2 text-[length:var(--vela-text-xs)] text-muted"
              role="status"
              data-pr-checkout-loading="true"
            >
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              <span>
                {t('herdr.prCheckout.lookingUp', { number: parsedPr.number })}
              </span>
            </div>
          ) : resolvedPr && tone ? (
            <div
              className="flex items-start gap-2.5 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-3 py-2.5"
              data-pr-checkout-preview="true"
              data-pr-number={resolvedPr.number}
            >
              <GitPullRequest
                size={14}
                className={`mt-0.5 flex-none ${tone.iconClass}`}
                aria-hidden="true"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-[length:var(--vela-text-sm)] font-medium text-ink">
                  {resolvedPr.title}
                </span>
                <span className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted">
                  <span>#{resolvedPr.number}</span>
                  {resolvedPr.headRefName || resolvedPr.baseRefName ? (
                    <span className="truncate">
                      · {resolvedPr.headRefName || '?'} →{' '}
                      {resolvedPr.baseRefName || '?'}
                    </span>
                  ) : null}
                  {resolvedPr.authorLogin ? (
                    <span className="text-subtle">
                      · {resolvedPr.authorLogin}
                    </span>
                  ) : null}
                  {resolvedPr.isCrossRepository ? (
                    <span className="inline-flex items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-1.5 py-px text-[10px] text-muted">
                      {t('herdr.prCheckout.forkBadge')}
                    </span>
                  ) : null}
                </span>
              </div>
              <span
                className={`inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] px-2 py-0.5 text-[11px] font-medium ${tone.pillClass}`}
              >
                {t(tone.labelKey)}
              </span>
            </div>
          ) : fallbackDirectGit && parsedPr ? (
            <p
              className="m-0 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-3 py-2 text-[length:var(--vela-text-xs)] text-muted"
              role="status"
              data-pr-checkout-direct-git="true"
            >
              {t('herdr.prCheckout.directGitFallback', {
                number: parsedPr.number,
              })}
            </p>
          ) : null}

          {lookupBlockingError ? (
            <p className={formStyles.error} role="alert">
              {lookupBlockingError}
            </p>
          ) : null}

          <Field
            label={t('herdr.prCheckout.agentLabel')}
            htmlFor="checkout-pr-agent"
          >
            <Select
              id="checkout-pr-agent"
              label={t('herdr.prCheckout.agentLabel')}
              value={agent}
              options={agentOptions}
              onChange={setAgent}
            />
          </Field>

          {checkoutError ? (
            <p className={formStyles.error} role="alert">
              {checkoutError}
            </p>
          ) : null}

          <footer className={formStyles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={checkingOut}>
                {t('common.action.cancel')}
              </Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              loading={checkingOut}
              disabled={!canSubmit}
              data-pr-checkout-submit="true"
            >
              {checkingOut
                ? t('herdr.prCheckout.checkingOut')
                : t('herdr.prCheckout.submitButton')}
            </Button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  )
}
