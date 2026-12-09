export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'cancelled'

export interface ApprovalRecord {
  id: string
  sessionId: string
  runId: string
  toolCallRowId: string | null
  toolCallId: string | null
  toolName: string
  summary: string
  input: unknown
  status: ApprovalStatus
  decisionReason: string | null
  decidedBy: string | null
  createdAt: string
  resolvedAt: string | null
}

export interface ResolveApprovalInput {
  approvalId: string
  decision: 'approved' | 'denied' | 'cancelled'
  reason?: string
  decidedBy?: string
  optionId?: string
}
