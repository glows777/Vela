import { z } from 'zod'

export const PERMISSION_CHOICE_HINT =
  'Choose a listed permission option by name or number.'

const choice = z.object({ id: z.string(), label: z.string() })
const field = z.object({
  key: z.string(),
  question: z.string(),
  type: z.enum(['string', 'boolean', 'integer', 'number', 'array']),
  required: z.boolean(),
  options: z.array(choice).optional(),
  skipId: z.string().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  minItems: z.number().optional(),
  maxItems: z.number().optional(),
  pattern: z.string().optional(),
  format: z.string().optional(),
})
const native = z.object({
  kind: z.enum(['permission', 'form', 'select', 'confirm', 'input', 'editor']),
  request: z.unknown(),
  fields: z.array(field).min(1),
  index: z.number().int().nonnegative(),
  group: z.string(),
  answers: z.record(
    z.string(),
    z.union([z.string(), z.boolean(), z.number(), z.array(z.string())]),
  ),
})
export type ExternalQuestion = z.infer<typeof native>
export function externalQuestion(input: unknown) {
  return z.object({ native }).safeParse(input).data?.native
}
export function questionInput(question: ExternalQuestion) {
  const field = question.fields[question.index]!
  const options = [
    ...(field.type === 'array' ? [] : (field.options ?? [])),
    ...(field.skipId ? [{ id: field.skipId, label: 'Skip this field' }] : []),
  ]
  return {
    native: question,
    question: field.question,
    reason: field.question,
    ...(options.length && { options }),
  }
}
export function answerQuestion(
  question: ExternalQuestion,
  decision: 'approved' | 'denied' | 'cancelled',
  optionId?: string,
  reason?: string,
) {
  const field = question.fields[question.index]!
  const answers = { ...question.answers }
  if (decision === 'approved') {
    const text =
      field.skipId && optionId === field.skipId
        ? ''
        : (optionId ?? reason ?? '')
    if (question.kind === 'permission' && !optionId)
      throw Error('Select a permission option explicitly')
    let value: string | number | boolean | string[] = text
    if (text || field.required) {
      if (field.type === 'array') {
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          throw Error('Enter choices as a JSON array of strings')
        }
        if (
          !Array.isArray(parsed) ||
          !parsed.every(
            (v): v is string =>
              typeof v === 'string' &&
              (!field.options || field.options.some((o) => o.id === v)),
          ) ||
          new Set(parsed).size !== parsed.length ||
          parsed.length < (field.minItems ?? 0) ||
          parsed.length > (field.maxItems ?? Infinity)
        )
          throw Error('Invalid set of choices')
        value = parsed
      } else if (field.options && !field.options.some((o) => o.id === text)) {
        const labelMatches = field.options.filter(
          (o) => o.label === text.trim(),
        )
        if (labelMatches.length !== 1)
          throw Error('Choose one of the listed options')
        value = labelMatches[0]!.id
      }
      if (field.type === 'boolean') {
        if (!['true', 'false'].includes(text))
          throw Error('Choose true or false')
        value = text === 'true'
      } else if (field.type === 'number' || field.type === 'integer') {
        value = Number(text)
        if (
          !text.trim() ||
          !Number.isFinite(value) ||
          (field.type === 'integer' && !Number.isInteger(value)) ||
          value < (field.minimum ?? -Infinity) ||
          value > (field.maximum ?? Infinity)
        )
          throw Error('Answer is outside the specified numeric range')
      } else if (
        field.type === 'string' &&
        (text.length < (field.minLength ?? 0) ||
          text.length > (field.maxLength ?? Infinity) ||
          (field.pattern && !new RegExp(field.pattern, 'u').test(text)))
      )
        throw Error('Answer does not match the field constraints')
      if (field.format) {
        const validator = {
          email: z.email(),
          uri: z.url(),
          date: z.iso.date(),
          'date-time': z.iso.datetime({ offset: true }),
        }[field.format]
        if (!validator?.safeParse(text).success)
          throw Error(`Expected ${field.format}`)
      }
      Object.defineProperty(answers, field.key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    if (question.index + 1 < question.fields.length)
      return { next: { ...question, index: question.index + 1, answers } }
  }
  const value = answers[field.key]
  let response: Record<string, unknown>
  if (question.kind === 'permission')
    response = {
      outcome:
        decision === 'approved'
          ? { outcome: 'selected', optionId }
          : { outcome: 'cancelled' },
    }
  else if (question.kind === 'form')
    response =
      decision === 'approved'
        ? { action: 'accept', content: answers }
        : { action: decision === 'denied' ? 'decline' : 'cancel' }
  else if (question.kind === 'confirm' && decision !== 'cancelled')
    response = { confirmed: decision === 'approved' && value === true }
  else response = decision === 'approved' ? { value } : { cancelled: true }
  return { response }
}
