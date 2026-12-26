/**
 * Reusable debounced local + remote branch loader backed by
 * `window.vela.herdr.listWorktreeBranches`. Cancels cleanly when disabled,
 * unmounted, or when the target machine/folder changes.
 */

import { useEffect, useRef, useState } from 'react'
import type { HerdrListWorktreeBranchesResult } from '../../shared/herdr-worktree.ts'
import { errorMessage } from '../errors.ts'
import { getHerdrBridge } from './herdr-store.ts'

export type WorktreeBranchesState = {
  loading: boolean
  result: HerdrListWorktreeBranchesResult | null
  error: string | null
  isNotGitRepo: boolean
}

type KeyedBranchesState = WorktreeBranchesState & {
  targetKey: string
}

const EMPTY_STATE: WorktreeBranchesState = {
  loading: false,
  result: null,
  error: null,
  isNotGitRepo: false,
}

const NOT_GIT_REPO_RE =
  /not a git repository|does not exist|not a directory|must be run in a work tree/i

export function useWorktreeBranches({
  enabled,
  machine,
  repoPath,
  debounceMs = 0,
}: {
  enabled: boolean
  machine: string | null
  repoPath: string | null | undefined
  debounceMs?: number
}): WorktreeBranchesState {
  const [state, setState] = useState<KeyedBranchesState>({
    targetKey: '',
    ...EMPTY_STATE,
  })
  const seqRef = useRef(0)

  const trimmedPath = repoPath?.trim() ?? ''
  const targetMachine = machine?.trim() || null
  const targetKey =
    enabled && trimmedPath ? `${targetMachine ?? ''}::${trimmedPath}` : ''
  const hasListBridge = Boolean(getHerdrBridge()?.listWorktreeBranches)

  useEffect(() => {
    const seq = ++seqRef.current
    if (!targetKey) {
      setState({ targetKey: '', ...EMPTY_STATE })
      return
    }
    const listBranches = getHerdrBridge()?.listWorktreeBranches
    if (!listBranches) {
      setState({ targetKey, ...EMPTY_STATE })
      return
    }

    let cancelled = false
    setState({
      targetKey,
      loading: true,
      result: null,
      error: null,
      isNotGitRepo: false,
    })

    const run = () => {
      void listBranches({
        machine: targetMachine,
        repoPath: trimmedPath,
      }).then(
        (result) => {
          if (cancelled || seqRef.current !== seq) return
          setState({
            targetKey,
            loading: false,
            result,
            error: null,
            isNotGitRepo: false,
          })
        },
        (cause) => {
          if (cancelled || seqRef.current !== seq) return
          const msg = errorMessage(cause)
          setState({
            targetKey,
            loading: false,
            result: null,
            error: msg,
            isNotGitRepo: NOT_GIT_REPO_RE.test(msg),
          })
        },
      )
    }

    if (debounceMs > 0) {
      const timer = window.setTimeout(run, debounceMs)
      return () => {
        cancelled = true
        window.clearTimeout(timer)
      }
    }

    run()
    return () => {
      cancelled = true
    }
  }, [targetKey, targetMachine, trimmedPath, debounceMs])

  if (!targetKey) return EMPTY_STATE
  if (state.targetKey !== targetKey) {
    return {
      loading: hasListBridge,
      result: null,
      error: null,
      isNotGitRepo: false,
    }
  }
  return {
    loading: state.loading,
    result: state.result,
    error: state.error,
    isNotGitRepo: state.isNotGitRepo,
  }
}
