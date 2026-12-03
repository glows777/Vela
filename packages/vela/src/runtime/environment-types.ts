import { z } from 'zod'
import { isPlainObject } from '../shared/interpolate.ts'

import { skillNamePattern } from './skill-materializer.ts'

const variable = /^[A-Za-z_][A-Za-z0-9_]*$/u
const credentialReference =
  /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/u

/** Accept both owner credential reference forms supported by existing configs. */
export function credentialHostVariable(reference: string) {
  const match = credentialReference.exec(reference)
  return match?.[1] ?? match?.[2]
}

// Validate entries individually so every legal variable name survives, including __proto__.
function variables<T>(value: z.ZodType<T>) {
  return z
    .custom<Record<string, unknown>>(isPlainObject, 'expected a variable map')
    .transform((record) => Object.entries(record))
    .pipe(z.array(z.tuple([z.string().regex(variable), value])))
    .transform((entries) => Object.fromEntries(entries))
}

const names = z.array(z.string())
const boundary = z.strictObject({
  network: z.enum(['on', 'off', 'restricted']).default('on'),
  allow: names.optional(),
  env: variables(z.string()).optional(),
  credentials: variables(
    z.strictObject({
      value: z
        .string()
        .regex(credentialReference, 'expected a host variable reference'),
      origins: names,
    }),
  ).optional(),
  skills: z
    .array(z.string().regex(skillNamePattern, 'invalid skill name'))
    .optional(),
  mcp: z
    .array(z.string().regex(/^[A-Za-z0-9_-]+$/u, 'invalid MCP server name'))
    .optional(),
  prompts: z
    .array(
      z
        .string()
        .min(1)
        .refine(
          (name) =>
            !/[*/\\\s]/u.test(name) &&
            !name.includes('..') &&
            !name.includes('\0'),
          'invalid prompt template name',
        ),
    )
    .optional(),
})
const dockerSpec = boundary.extend({
  type: z.literal('docker').default('docker'),
  image: z.string(),
})

/** Owner declarations. Host variable references are resolved only when opening a sandbox. */
export type EnvironmentBoundaryPolicy = z.output<typeof boundary>
export type EnvironmentSpec = {
  type: 'docker'
  image: string
  policy: EnvironmentBoundaryPolicy
}

export function parseEnvironmentSpec(
  name: string,
  entry: unknown,
): EnvironmentSpec {
  const parsed = dockerSpec.safeParse(entry)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    throw Error(
      `Invalid Docker configuration for owner environment "${name}" (${issue.path.join('.') || 'definition'}): ${issue.message}`,
    )
  }
  const { type, image, ...policy } = parsed.data
  return { type, image, policy }
}
