/**
 * Zod v4 wire DTO schemas for Herdr abnormal bare-shell agent disconnect state
 * (`DisconnectedInfo`) and reconnect mode enum.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'

export const HerdrDisconnectedInfoSchema = z
  .object({
    agent: z.string(),
    sessionId: z.string().optional(),
    command: z.string().optional(),
    reason: z.string(),
    detectedAtMs: timestampMs().optional(),
  })
  .meta({ id: 'HerdrDisconnectedInfo' })

export const HerdrReconnectDisconnectedModeSchema = z
  .enum(['in-place', 'relaunch', 'reused'])
  .meta({ id: 'HerdrReconnectDisconnectedMode' })
