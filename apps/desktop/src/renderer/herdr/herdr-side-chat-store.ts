/**
 * Renderer store (`useSyncExternalStore`) and pure helpers for unified GUI
 * `/btw` & `/side` side chat cards scoped by `terminal.address`.
 */

import type { ComposerAttachment } from '../../shared/bridge.ts'
import type {
  HerdrSideChatErrorCode,
  HerdrSideChatVia,
} from '../../shared/herdr.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { getLocaleState } from '../i18n.tsx'
import { getHerdrBridge } from './herdr-store.ts'

const MAX_SIDE_CHAT_CARDS = 5
export const MAX_SIDE_CHAT_EXCHANGES = 20

const BTW_COMMAND_RE = /^(\/(?:btw|side))(?:\s+([\s\S]*))?$/i

type SideChatExchangeStatus = 'asking' | 'answered' | 'failed' | 'cancelled'

export type SideChatExchange = {
  id: string
  requestId: string
  question: string
  answer: string
  error?: string
  errorCode?: HerdrSideChatErrorCode
  status: SideChatExchangeStatus
}

export type SideChatCard = {
  id: string
  terminalAddress: string
  thread: string | null
  via: HerdrSideChatVia | null
  folded: boolean
  exchanges: SideChatExchange[]
  createdAtMs: number
}

export type ParsedBtwCommand = {
  command: '/btw' | '/side'
  question: string
}

export type SideChatSubmitOutcome =
  | { handled: false }
  | { handled: true; accepted: boolean; notice?: string }

export function parseBtwQuestion(text: string): ParsedBtwCommand | null {
  const trimmed = text.trim()
  const match = BTW_COMMAND_RE.exec(trimmed)
  if (!match) return null
  return {
    command: match[1]!.toLowerCase() as '/btw' | '/side',
    question: (match[2] ?? '').trim(),
  }
}

export function quoteSideExchanges(
  exchanges: readonly SideChatExchange[],
): string {
  const blocks: string[] = []
  for (const exchange of exchanges) {
    if (exchange.status !== 'answered' || !exchange.answer.trim()) continue
    const qLines = exchange.question
      .trim()
      .split(/\r?\n/)
      .map((line, idx) =>
        idx === 0 ? `> **Side question:** ${line}` : `> ${line}`,
      )
    const aLines = exchange.answer
      .trim()
      .split(/\r?\n/)
      .map((line) => (line ? `> ${line}` : '>'))
    blocks.push([...qLines, '>', ...aLines].join('\n'))
  }
  return blocks.join('\n\n')
}

export function trySubmitSideChat(
  text: string,
  attachments: ComposerAttachment[] | undefined,
  ask: (question: string) => void,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): SideChatSubmitOutcome {
  const parsed = parseBtwQuestion(text)
  if (!parsed) return { handled: false }
  if (attachments?.length) {
    return {
      handled: true,
      accepted: false,
      notice: t('herdr.sideChat.error.noAttachments'),
    }
  }
  if (!parsed.question) {
    return {
      handled: true,
      accepted: false,
      notice: t('herdr.sideChat.error.emptyQuestion'),
    }
  }
  ask(parsed.question)
  return { handled: true, accepted: true }
}

const EMPTY_CARDS: readonly SideChatCard[] = []
const cardsByTerminal = new Map<string, SideChatCard[]>()
const listeners = new Set<() => void>()
let seq = 0

function nextId(prefix: string): string {
  seq += 1
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : String(Date.now())
  return `${prefix}-${seq}-${suffix}`
}

function notify(): void {
  for (const listener of listeners) listener()
}

function setCards(address: string, next: SideChatCard[]): void {
  if (next.length === 0) cardsByTerminal.delete(address)
  else cardsByTerminal.set(address, next)
  notify()
}

export function subscribeSideChatStore(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getSideChatCards(address: string): readonly SideChatCard[] {
  return cardsByTerminal.get(address) ?? EMPTY_CARDS
}

function isCardAsking(card: SideChatCard): boolean {
  return card.exchanges.some((ex) => ex.status === 'asking')
}

function updateCard(
  address: string,
  cardId: string,
  updater: (card: SideChatCard) => SideChatCard,
): boolean {
  const current = cardsByTerminal.get(address)
  if (!current) return false
  let found = false
  const next = current.map((card) => {
    if (card.id !== cardId) return card
    found = true
    return updater(card)
  })
  if (!found) return false
  setCards(address, next)
  return true
}

function settleExchange(input: {
  address: string
  cardId: string
  exchangeId: string
  requestId: string
  result:
    | {
        ok: true
        answer: string
        via: HerdrSideChatVia
        thread: string | null
      }
    | {
        ok: false
        code: HerdrSideChatErrorCode
        message: string
      }
}): void {
  const current = cardsByTerminal.get(input.address)
  const card = current?.find((item) => item.id === input.cardId)
  const exchange = card?.exchanges.find(
    (item) =>
      item.id === input.exchangeId && item.requestId === input.requestId,
  )
  if (!card || !exchange || exchange.status !== 'asking') {
    if (
      input.result.ok &&
      input.result.thread &&
      input.result.thread !== card?.thread
    ) {
      void getHerdrBridge()
        ?.closeSideChat({ thread: input.result.thread })
        .catch(() => {})
    }
    return
  }

  updateCard(input.address, input.cardId, (prev) => {
    const exchanges = prev.exchanges.map((item) => {
      if (item.id !== input.exchangeId) return item
      if (input.result.ok) {
        return {
          ...item,
          status: 'answered' as const,
          answer: input.result.answer,
          error: undefined,
          errorCode: undefined,
        }
      }
      const cancelled = input.result.code === 'side_question_cancelled'
      return {
        ...item,
        status: cancelled ? ('cancelled' as const) : ('failed' as const),
        error: input.result.message,
        errorCode: input.result.code,
      }
    })
    if (input.result.ok) {
      return {
        ...prev,
        via: input.result.via,
        thread: input.result.thread,
        exchanges,
      }
    }
    return {
      ...prev,
      thread: input.result.code === 'side_question_gone' ? null : prev.thread,
      exchanges,
    }
  })
}

function dispatchAsk(input: {
  address: string
  cardId: string
  exchangeId: string
  requestId: string
  question: string
  thread?: string
}): void {
  const bridge = getHerdrBridge()
  if (!bridge) {
    const t = createTranslator(getLocaleState().locale)
    settleExchange({
      address: input.address,
      cardId: input.cardId,
      exchangeId: input.exchangeId,
      requestId: input.requestId,
      result: {
        ok: false,
        code: 'side_question_failed',
        message: t('herdr.sideChat.error.bridgeUnavailable'),
      },
    })
    return
  }

  void bridge
    .askSideChat({
      terminal: input.address,
      question: input.question,
      requestId: input.requestId,
      ...(input.thread ? { thread: input.thread } : {}),
    })
    .then(
      (result) => {
        settleExchange({
          address: input.address,
          cardId: input.cardId,
          exchangeId: input.exchangeId,
          requestId: input.requestId,
          result,
        })
      },
      (cause) => {
        settleExchange({
          address: input.address,
          cardId: input.cardId,
          exchangeId: input.exchangeId,
          requestId: input.requestId,
          result: {
            ok: false,
            code: 'side_question_failed',
            message: errorMessage(cause),
          },
        })
      },
    )
}

function releaseCardBackend(card: SideChatCard): void {
  const bridge = getHerdrBridge()
  if (!bridge) return
  for (const ex of card.exchanges) {
    if (ex.status === 'asking') {
      void bridge.cancelSideChat({ requestId: ex.requestId }).catch(() => {})
    }
  }
  if (card.thread) {
    void bridge.closeSideChat({ thread: card.thread }).catch(() => {})
  }
}

export function askNewSideQuestion(address: string, question: string): void {
  const trimmed = question.trim()
  if (!trimmed) return
  const cardId = nextId('sc')
  const exchangeId = nextId('sx')
  const requestId = nextId('sr')

  const existing = (cardsByTerminal.get(address) ?? []).map((card) =>
    card.folded ? card : { ...card, folded: true },
  )
  const created: SideChatCard = {
    id: cardId,
    terminalAddress: address,
    thread: null,
    via: null,
    folded: false,
    exchanges: [
      {
        id: exchangeId,
        requestId,
        question: trimmed,
        answer: '',
        status: 'asking',
      },
    ],
    createdAtMs: Date.now(),
  }

  const combined = [...existing, created]
  while (combined.length > MAX_SIDE_CHAT_CARDS) {
    const evicted = combined.shift()
    if (evicted) releaseCardBackend(evicted)
  }
  setCards(address, combined)
  dispatchAsk({
    address,
    cardId,
    exchangeId,
    requestId,
    question: trimmed,
  })
}

export function askSideFollowUp(
  address: string,
  cardId: string,
  question: string,
): void {
  const trimmed = question.trim()
  if (!trimmed) return
  const card = cardsByTerminal.get(address)?.find((item) => item.id === cardId)
  if (
    !card?.thread ||
    isCardAsking(card) ||
    card.exchanges.length >= MAX_SIDE_CHAT_EXCHANGES
  ) {
    return
  }
  const exchangeId = nextId('sx')
  const requestId = nextId('sr')
  const thread = card.thread

  updateCard(address, cardId, (prev) => ({
    ...prev,
    folded: false,
    exchanges: [
      ...prev.exchanges,
      {
        id: exchangeId,
        requestId,
        question: trimmed,
        answer: '',
        status: 'asking',
      },
    ],
  }))

  dispatchAsk({
    address,
    cardId,
    exchangeId,
    requestId,
    question: trimmed,
    thread,
  })
}

export function cancelSideQuestion(address: string, cardId: string): void {
  const card = cardsByTerminal.get(address)?.find((item) => item.id === cardId)
  if (!card) return
  const active = card.exchanges.find((ex) => ex.status === 'asking')
  if (!active) return
  const t = createTranslator(getLocaleState().locale)
  updateCard(address, cardId, (prev) => ({
    ...prev,
    exchanges: prev.exchanges.map((ex) =>
      ex.id === active.id
        ? {
            ...ex,
            status: 'cancelled' as const,
            error: t('herdr.sideChat.cancelled'),
            errorCode: 'side_question_cancelled' as const,
          }
        : ex,
    ),
  }))
  void getHerdrBridge()
    ?.cancelSideChat({ requestId: active.requestId })
    .catch(() => {})
}

export function toggleFoldSideQuestion(address: string, cardId: string): void {
  const current = cardsByTerminal.get(address)
  const target = current?.find((item) => item.id === cardId)
  if (!current || !target) return
  const nextFolded = !target.folded
  setCards(
    address,
    current.map((card) => {
      if (card.id === cardId) return { ...card, folded: nextFolded }
      return nextFolded ? card : { ...card, folded: true }
    }),
  )
}

export function closeSideQuestion(address: string, cardId: string): void {
  const current = cardsByTerminal.get(address)
  if (!current) return
  const target = current.find((item) => item.id === cardId)
  if (!target) return
  setCards(
    address,
    current.filter((card) => card.id !== cardId),
  )
  releaseCardBackend(target)
}
