import { z } from 'zod'

export const waitForInputSchema = z
  .object({
    question: z.string().optional(),
    reason: z.string().optional(),
    options: z
      .array(
        z
          .object({
            id: z.string().trim().min(1),
            label: z.string().trim().min(1),
            description: z.string().trim().optional(),
            recommended: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict()

export type WaitForInput = z.infer<typeof waitForInputSchema>

export function normalizeWaitForInput(input: WaitForInput) {
  const question = (input.question ?? input.reason)?.trim()
  if (!question || question.length > 2000) {
    throw new Error('Supply a question (or reason) of 1 to 2000 characters')
  }
  const options = waitForInputSchema.shape.options.parse(input.options)
  if (
    options &&
    new Set(options.map((option) => option.id)).size !== options.length
  ) {
    throw new Error('Each question option must have a distinct id')
  }
  return { question, reason: question, ...(options ? { options } : {}) }
}

// Legacy waiting approvals contain only a reason.
export function storedQuestionOptions(input: unknown) {
  return waitForInputSchema.pick({ options: true }).strip().safeParse(input)
    .data?.options
}
