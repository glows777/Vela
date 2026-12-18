/**
 * External store bridging `window.vela.herdr` snapshots into React components.
 * Degrades cleanly to `connection: 'disabled'` when `window.vela.herdr` is absent
 * (for example, stub-main renderer tests).
 */

import { useSyncExternalStore } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrBridge, HerdrSnapshot } from '../../shared/herdr.ts'

const DISABLED_HERDR_SNAPSHOT: HerdrSnapshot = {
  connection: 'disabled',
  socketPath: null,
  version: null,
  coreName: null,
  features: [],
  terminals: [],
  machines: [],
  docs: {},
  templates: [],
  herdrAppAvailable: false,
  sessionTitles: {},
}

type Listener = () => void

type HerdrStoreState = {
  snapshot: HerdrSnapshot
  ready: boolean
}

let currentState: HerdrStoreState = {
  snapshot: DISABLED_HERDR_SNAPSHOT,
  ready: false,
}
let started = false
const listeners = new Set<Listener>()

function emit() {
  for (const listener of listeners) listener()
}

export function getHerdrBridge(): HerdrBridge<Message> | undefined {
  if (typeof window === 'undefined') return undefined
  return window.vela?.herdr
}

function startHerdrStore(): void {
  if (started) return
  const bridge = getHerdrBridge()
  if (!bridge) {
    if (!currentState.ready) {
      currentState = { snapshot: DISABLED_HERDR_SNAPSHOT, ready: true }
      emit()
    }
    return
  }
  started = true
  bridge.onSnapshot((next) => {
    currentState = { snapshot: next, ready: true }
    emit()
  })
  void bridge
    .getSnapshot()
    .then((next) => {
      currentState = { snapshot: next, ready: true }
      emit()
    })
    .catch(() => {
      if (!currentState.ready) {
        currentState = { snapshot: currentState.snapshot, ready: true }
        emit()
      }
    })
}

export function getHerdrSnapshot(): HerdrSnapshot {
  return currentState.snapshot
}

function getHerdrStoreState(): HerdrStoreState {
  return currentState
}

const SERVER_STATE: HerdrStoreState = {
  snapshot: DISABLED_HERDR_SNAPSHOT,
  ready: true,
}

function subscribe(listener: Listener): () => void {
  if (!started) startHerdrStore()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useHerdrStoreState(): HerdrStoreState {
  return useSyncExternalStore(subscribe, getHerdrStoreState, () => SERVER_STATE)
}
