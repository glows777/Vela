import { isIP } from 'node:net'
import {
  credentialHostVariable,
  type EnvironmentBoundaryPolicy,
} from '../environment-types.ts'
import type { DockerCredential } from './credential-binding.ts'

const dnsHost =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

function origin(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(value)
  )
    return
  try {
    const parsed = new URL(value)
    return dnsHost.test(parsed.hostname) && !isIP(parsed.hostname)
      ? parsed.origin
      : undefined
  } catch {
    return
  }
}

function invalidCredential(environment: string, reason: string): never {
  throw Error(
    `Invalid Docker credentials for owner environment "${environment}": ${reason}`,
  )
}

export function describeDockerCredentials(
  credentials: EnvironmentBoundaryPolicy['credentials'],
  network: EnvironmentBoundaryPolicy['network'],
  environment: string,
  hostEnv: Record<string, string | undefined>,
) {
  const invalid = (description: string): never =>
    invalidCredential(environment, description)
  if (credentials === undefined) return []
  if (network === 'off') invalid('credentials cannot be used with network off')

  return Object.entries(credentials).map(([variable, entry]) => {
    if (entry.origins.length === 0)
      return invalid(`${variable} requires at least one exact HTTPS origin`)
    const origins = entry.origins.map(
      (value) =>
        origin(value) ??
        invalid(
          `${variable} requires exact HTTPS origins with the default port`,
        ),
    )
    const host = credentialHostVariable(entry.value)!
    return {
      name: variable,
      reference: entry.value,
      origins: [...new Set(origins)],
      present: Object.hasOwn(hostEnv, host) && Boolean(hostEnv[host]),
    }
  })
}

export function ownerDockerCredentials(
  credentials: EnvironmentBoundaryPolicy['credentials'],
  network: EnvironmentBoundaryPolicy['network'],
  environment: string,
  hostEnv: Record<string, string | undefined> = {},
): DockerCredential[] {
  return describeDockerCredentials(
    credentials,
    network,
    environment,
    hostEnv,
  ).map(({ name, reference, present, origins }) => {
    const host = credentialHostVariable(reference)!
    const value = hostEnv[host]
    if (!present || !value)
      return invalidCredential(
        environment,
        `host variable ${host} is unset or empty`,
      )
    if (/[\r\n\0]/u.test(value))
      return invalidCredential(
        environment,
        `host variable ${host} contains invalid header characters`,
      )
    return { variable: name, value, origins }
  })
}

/** Keep declarations and resolved values together for Docker's persistent configuration label. */
export function ownerDockerEnv(
  { env, credentials }: EnvironmentBoundaryPolicy,
  hostEnv: Record<string, string | undefined>,
) {
  if (!env) return
  const credentialSources = new Set(
    Object.values(credentials ?? {}).map(({ value }) =>
      credentialHostVariable(value),
    ),
  )
  return Object.keys(env)
    .sort()
    .map((name) => {
      if (
        name === 'HOME' ||
        name === 'TMPDIR' ||
        /^(?:https?|ftp|all|no)_proxy$/iu.test(name)
      )
        throw Error(`Docker env variable ${name} is reserved`)
      const source = env[name]!
      const reference = /^\$([A-Za-z_][A-Za-z0-9_]*)$/u.exec(source)?.[1]
      if (
        (credentials && Object.hasOwn(credentials, name)) ||
        (reference && credentialSources.has(reference))
      )
        throw Error(`Docker env variable ${name} conflicts with a credential`)
      let value = source
      if (reference) {
        const hostValue = Object.hasOwn(hostEnv, reference)
          ? hostEnv[reference]
          : undefined
        if (hostValue === undefined)
          throw Error(
            `Docker env variable ${name}: host variable ${reference} is unset`,
          )
        value = hostValue
      }
      if (value.includes('\0'))
        throw Error(`Docker env variable ${name} contains NUL`)
      return { name, source, value }
    })
}
