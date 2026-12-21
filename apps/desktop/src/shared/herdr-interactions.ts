/** Serializable approval and side-chat interaction types for Herdr terminals. */

export type HerdrApprovalKind = 'permission' | 'question' | 'auth'

type HerdrApprovalMode =
  | 'numbered'
  | 'confirm'
  | 'text-input'
  | 'inline-terminal'

type HerdrApprovalOption = {
  label: string
  keys: string[]
  primary?: boolean
}

type HerdrParsedApproval = {
  kind: HerdrApprovalKind
  mode: HerdrApprovalMode
  title: string
  screen: string
  options?: HerdrApprovalOption[]
}

export type HerdrApprovalSnapshot = {
  address: string
  foregroundPid: number | null
  turn: number
  statusKind: HerdrApprovalKind | null
  parsed: HerdrParsedApproval
  observedAtMs: number
}

export type HerdrApprovalAction =
  | { kind: 'keys'; keys: string[] }
  | { kind: 'text'; text: string }

export type HerdrResolveApprovalInput = {
  terminal: string
  expectedForegroundPid: number | null
  expectedTurn: number
  action: HerdrApprovalAction
}

export type HerdrResolveApprovalResult =
  | { ok: true; via: 'automatic_input' | 'keys' | 'send' }
  | { ok: false; stale: boolean; reason: string }

export type HerdrSideChatVia = 'fork' | 'native' | 'summary'

export type HerdrSideChatErrorCode =
  | 'side_question_unsupported'
  | 'side_question_no_conversation'
  | 'side_question_busy'
  | 'side_question_invalid'
  | 'side_question_gone'
  | 'side_question_cancelled'
  | 'side_question_timeout'
  | 'side_question_failed'

export type HerdrSideChatAskInput = {
  terminal: string
  question: string
  requestId: string
  thread?: string
}

export type HerdrSideChatAskResult =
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

export type HerdrSideChatCancelInput = {
  requestId: string
}

export type HerdrSideChatCloseInput = {
  thread: string
}
