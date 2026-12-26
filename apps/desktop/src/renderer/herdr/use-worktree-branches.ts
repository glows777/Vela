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
  const [state, setState] = useState<WorktreeBranchesState>({
    loading: false,
    result: null,
    error: null,
    isNotGitRepo: false,
  })
  const seqRef = useRef(0)

  const trimmedPath = repoPath?.trim() ?? ''
  const targetMachine = machine?.trim() || null

  useEffect(() => {
    const seq = ++seqRef.current
    if (!enabled || !trimmedPath) {
      setState({
        loading: false,
        result: null,
        error: null,
        isNotGitRepo: false,
      })
      return
    }
    const listBranches = getHerdrBridge()?.listWorktreeBranches
    if (!listBranches) {
      setState({
        loading: false,
        result: null,
        error: null,
        isNotGitRepo: false,
      })
      return
    }

    let cancelled = false
    setState((prev) => ({
      ...prev,
      loading: true,
      error: null,
      isNotGitRepo: false,
    }))

    const run = () => {
      void listBranches({
        machine: targetMachine,
        repoPath: trimmedPath,
      }).then(
        (result) => {
          if (cancelled || seqRef.current !== seq) return
          setState({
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
  }, [enabled, targetMachine, trimmedPath, debounceMs])

  return state
}
