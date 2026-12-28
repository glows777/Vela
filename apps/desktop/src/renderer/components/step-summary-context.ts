/**
 * React context propagating live & cached settled step-group LLM summaries
 * (`segmentKey -> { en, zh }`) down to `AssistantBody` / `TurnRollup` without
 * prop-drilling through unrelated conversation layout shells.
 */

import { createContext, useContext } from 'react'
import type { HerdrLocalizedSummary } from '../../shared/herdr-step-summary.ts'

const EMPTY_STEP_SUMMARIES: ReadonlyMap<string, HerdrLocalizedSummary> =
  new Map()

export const StepSummaryContext =
  createContext<ReadonlyMap<string, HerdrLocalizedSummary>>(
    EMPTY_STEP_SUMMARIES,
  )

export function useStepSummaryMap(): ReadonlyMap<
  string,
  HerdrLocalizedSummary
> {
  return useContext(StepSummaryContext)
}
