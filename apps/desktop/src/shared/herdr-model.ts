/** Serializable model, reasoning-effort, and execution-mode control types for Herdr agents. */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_MODEL_MODELS } from './protocol/herdr-model-contract.ts'

type M = InferModelMap<typeof HERDR_MODEL_MODELS>

export type HerdrModelState = M['HerdrModelState']
export type HerdrModelVia = HerdrModelState['via']
export type HerdrControlCapability = HerdrModelState['capabilities']['model']
export type HerdrModelChoice = HerdrModelState['models'][number]
export type HerdrModeChoice = HerdrModelState['modes'][number]
export type HerdrModelChangeInput = M['HerdrModelChangeInput']
export type HerdrModelChangeErrorCode = M['HerdrModelChangeErrorCode']
export type HerdrModelChangeResult = M['HerdrModelChangeResult']
