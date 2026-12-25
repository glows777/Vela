/** Serializable approval and side-chat interaction types for Herdr terminals. */

export type HerdrApprovalKind = 'permission' | 'question' | 'auth'

type HerdrApprovalMode =
  | 'numbered'
  | 'confirm'
  | 'text-input'
  | 'inline-terminal'

export type HerdrApprovalContext = {
  title: string
  detail: string[]
  command?: string
  notes: string[]
  queue?: string
  clipped?: boolean
  raw?: string
  fromCall?: boolean
}

export type HerdrApprovalSubmit = {
  label: string
  row: number
}

export type HerdrApprovalOption = {
  label: string
  keys: string[]
  primary?: boolean
  number?: string
  selected?: boolean
  checked?: boolean
  value?: string
  cycles?: boolean
  free?: boolean
  detail?: string
  freeText?: boolean
}

export type HerdrParsedApproval = {
  kind: HerdrApprovalKind
  mode: HerdrApprovalMode
  title: string
  screen: string
  options?: HerdrApprovalOption[]
  header?: string
  context?: HerdrApprovalContext
  submit?: HerdrApprovalSubmit
  cursor?: number
  bare?: boolean
  cancel?: boolean
  hints?: string
  fromCall?: boolean
  spaceToggles?: boolean
  moreAbove?: number
  moreBelow?: number
}

export type HerdrApprovalSnapshot = {
  address: string
  foregroundPid: number | null
  turn: number
  statusKind: HerdrApprovalKind | null
  parsed: HerdrParsedApproval
  observedAtMs: number
  unreported?: boolean
  promptKey?: string
}

export type HerdrApprovalAction =
  | { kind: 'keys'; keys: string[] }
  | { kind: 'text'; text: string }
  | { kind: 'select'; optionIndex: number }
  | { kind: 'toggle'; optionIndex: number }
  | { kind: 'inline-text'; optionIndex: number; text: string }
  | { kind: 'cycle'; optionIndex: number; direction: 'left' | 'right' }
  | { kind: 'scroll'; delta: number; expectedMoreAbove?: number }
  | { kind: 'submit' }
  | { kind: 'cancel' }

export type HerdrResolveApprovalInput = {
  terminal: string
  expectedForegroundPid: number | null
  expectedTurn: number
  action: HerdrApprovalAction
  expectedPromptKey?: string
  allowUnreported?: boolean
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
