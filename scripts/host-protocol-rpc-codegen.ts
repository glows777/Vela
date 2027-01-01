/**
 * Typed Swift RPC request enum & `BridgeRPCClientHost` method-binding generator
 * driven directly from self-describing Zod v4 `HOST_PROTOCOL_CONTRACTS`.
 */

import { z } from 'zod'
import type {
  SwiftClientBindingMeta,
  SwiftMethodMeta,
} from '../apps/desktop/src/shared/protocol/contract.ts'
import { isBridgeExposed } from '../apps/desktop/src/shared/protocol/methods.ts'

export type JsonSchema = {
  type?: string | string[]
  format?: string
  enum?: unknown[]
  const?: unknown
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  additionalProperties?: boolean | JsonSchema
  propertyNames?: JsonSchema
  anyOf?: JsonSchema[]
  oneOf?: JsonSchema[]
  $ref?: string
  $defs?: Record<string, JsonSchema>
  'x-swift-type'?: string
  'x-swift-optional'?: boolean
  'x-swift-default'?: string
  'x-swift-omit-empty'?: 'raw' | 'trimmed'
  'x-swift-omit-when'?: string
  'x-swift-cases'?: Readonly<Record<string, string>>
  'x-swift-unlabeled'?: boolean
  'x-swift-exclude'?: boolean
  'x-swift-binding'?: SwiftClientBindingMeta | false
}

export interface SwiftFieldLike {
  jsonName: string
  swiftName: string
  swiftType: string
  isOptional: boolean
  isNullable: boolean
  isRequired: boolean
  defaultExpr?: string
}

export interface RpcTypeResolverHelpers {
  escapeSwiftIdent: (name: string) => string
  toCamelCase: (raw: string) => string
  resolveSwiftType: (
    schema: JsonSchema,
    jsonFieldName?: string,
  ) => { swiftType: string; isNullable: boolean }
  buildFields: (typeName: string, schema: JsonSchema) => SwiftFieldLike[]
}

interface RpcCaseField {
  jsonName: string
  swiftName: string
  swiftType: string
  isOptional: boolean
  isRequired: boolean
  isNullable: boolean
  defaultExpr?: string
  omitEmpty?: 'raw' | 'trimmed'
  omitWhen?: string
}

export interface ParsedRpcCase {
  caseName: string
  methodName: string
  actionName?: string
  fields: RpcCaseField[]
  resultSchema?: z.ZodType
  swiftBinding: SwiftClientBindingMeta | false | undefined
}

type ClientHostScope = 'bridge' | 'workspace' | 'usage' | 'herdr' | 'projects'

function capitalize(raw: string): string {
  return raw.length > 0 ? raw[0]!.toUpperCase() + raw.slice(1) : raw
}

function readMetaField<K extends keyof JsonSchema>(
  schema: JsonSchema,
  key: K,
): JsonSchema[K] {
  if (schema[key] !== undefined) return schema[key]
  if (Array.isArray(schema.anyOf)) {
    const nonNull = schema.anyOf.find((entry) => entry.type !== 'null')
    if (nonNull?.[key] !== undefined) return nonNull[key]
  }
  return undefined
}

function parseVariantFields(
  variantSchema: JsonSchema,
  helpers: RpcTypeResolverHelpers,
  skipActionDiscriminator: boolean,
): RpcCaseField[] {
  const properties = variantSchema.properties ?? {}
  const required = new Set(variantSchema.required ?? [])
  const fields: RpcCaseField[] = []

  for (const [jsonName, propSchema] of Object.entries(properties)) {
    if (
      jsonName === 'method' ||
      (skipActionDiscriminator && jsonName === 'action')
    ) {
      continue
    }
    if (readMetaField(propSchema, 'x-swift-exclude') === true) continue

    const swiftTypeMeta = readMetaField(propSchema, 'x-swift-type')
    const swiftOptionalMeta = readMetaField(propSchema, 'x-swift-optional')
    const swiftDefaultMeta = readMetaField(propSchema, 'x-swift-default')
    const omitEmpty = readMetaField(propSchema, 'x-swift-omit-empty')
    const omitWhen = readMetaField(propSchema, 'x-swift-omit-when')
    const isRequiredRaw = required.has(jsonName)

    let swiftType: string
    let isNullable = false
    let isOptional: boolean

    if (swiftTypeMeta) {
      swiftType = swiftTypeMeta
      isOptional =
        swiftOptionalMeta !== undefined
          ? swiftOptionalMeta
          : swiftType.endsWith('?')
    } else {
      const resolved = helpers.resolveSwiftType(propSchema, jsonName)
      isNullable = resolved.isNullable
      isOptional =
        swiftOptionalMeta !== undefined
          ? swiftOptionalMeta
          : !isRequiredRaw || resolved.isNullable
      swiftType =
        isOptional && !resolved.swiftType.endsWith('?')
          ? `${resolved.swiftType}?`
          : resolved.swiftType
    }

    const defaultExpr =
      swiftDefaultMeta !== undefined
        ? swiftDefaultMeta
        : isOptional
          ? 'nil'
          : undefined

    fields.push({
      jsonName,
      swiftName: helpers.toCamelCase(jsonName),
      swiftType,
      isOptional,
      isRequired: isRequiredRaw,
      isNullable,
      defaultExpr,
      omitEmpty,
      omitWhen,
    })
  }
  return fields
}

export function extractScopeRpcCases(
  scopeKey: string,
  methods: Record<
    string,
    {
      readonly exposure: Parameters<typeof isBridgeExposed>[0]
      readonly params: z.ZodType
      readonly result: z.ZodType
      readonly swift?: SwiftMethodMeta
    }
  >,
  sharedModels: Record<string, z.ZodType>,
  helpers: RpcTypeResolverHelpers,
): ParsedRpcCase[] {
  const exposedEntries = Object.entries(methods).filter(
    ([, spec]) => isBridgeExposed(spec.exposure) && spec.swift !== false,
  )
  const reqShape: Record<string, z.ZodType> = {}
  for (const [name, spec] of exposedEntries) {
    reqShape[name] = spec.params
  }

  const root = z.toJSONSchema(
    z.object({
      ...sharedModels,
      __rpcParams: z.object(reqShape),
    }),
    { io: 'input', unrepresentable: 'any' },
  ) as JsonSchema

  const rpcProps = root.properties?.__rpcParams?.properties ?? {}
  const cases: ParsedRpcCase[] = []

  for (const [methodName, spec] of exposedEntries) {
    const schema = rpcProps[methodName]
    if (!schema) {
      throw new Error(
        `Missing JSON Schema for ${scopeKey}.${methodName} params`,
      )
    }

    if (Array.isArray(schema.oneOf)) {
      for (const variant of schema.oneOf) {
        if (variant['x-swift-exclude'] === true) continue
        const actionConst = variant.properties?.action?.const
        if (typeof actionConst !== 'string') {
          throw new Error(
            `Unsupported non-action oneOf variant in ${scopeKey}.${methodName}`,
          )
        }
        const caseName = `${helpers.toCamelCase(methodName)}${capitalize(actionConst)}`
        cases.push({
          caseName,
          methodName,
          actionName: actionConst,
          fields: parseVariantFields(variant, helpers, true),
          resultSchema: spec.result,
          swiftBinding: variant['x-swift-binding'],
        })
      }
      continue
    }

    const caseName = helpers.toCamelCase(methodName)
    const swiftBinding: SwiftClientBindingMeta | false | undefined =
      spec.swift === 'scope-only' || spec.swift === false ? false : spec.swift
    cases.push({
      caseName,
      methodName,
      fields: parseVariantFields(schema, helpers, false),
      resultSchema: spec.result,
      swiftBinding,
    })
  }

  return cases
}

export function renderScopeRequestEnum(
  requestTypeName: string,
  cases: readonly ParsedRpcCase[],
  emitPublic: boolean,
  helpers: RpcTypeResolverHelpers,
): string {
  const access = emitPublic ? 'public ' : ''
  const lines: string[] = [
    `${access}enum ${requestTypeName}: Encodable, Sendable, Equatable {`,
  ]

  const codingKeys = new Map<string, string>()
  codingKeys.set('method', 'method')
  if (cases.some((c) => c.actionName !== undefined)) {
    codingKeys.set('action', 'action')
  }

  for (const c of cases) {
    for (const f of c.fields) {
      codingKeys.set(f.swiftName, f.jsonName)
    }
    if (c.fields.length === 0) {
      lines.push(`    case ${helpers.escapeSwiftIdent(c.caseName)}`)
      continue
    }
    const params = c.fields.map((f) => {
      const def = f.defaultExpr !== undefined ? ` = ${f.defaultExpr}` : ''
      return `${helpers.escapeSwiftIdent(f.swiftName)}: ${f.swiftType}${def}`
    })
    if (params.length <= 2) {
      lines.push(
        `    case ${helpers.escapeSwiftIdent(c.caseName)}(${params.join(', ')})`,
      )
    } else {
      lines.push(`    case ${helpers.escapeSwiftIdent(c.caseName)}(`)
      params.forEach((param, idx) => {
        lines.push(`        ${param}${idx < params.length - 1 ? ',' : ''}`)
      })
      lines.push('    )')
    }
  }

  lines.push('')
  lines.push('    enum CodingKeys: String, CodingKey {')
  for (const [swiftName, jsonName] of codingKeys.entries()) {
    const ident = helpers.escapeSwiftIdent(swiftName)
    if (swiftName === jsonName) {
      lines.push(`        case ${ident}`)
    } else {
      lines.push(`        case ${ident} = "${jsonName}"`)
    }
  }
  lines.push('    }')

  lines.push('')
  lines.push('    public func encode(to encoder: Encoder) throws {')
  lines.push(
    '        var container = encoder.container(keyedBy: CodingKeys.self)',
  )
  lines.push('        switch self {')
  for (const c of cases) {
    if (c.fields.length === 0) {
      lines.push(`        case .${helpers.escapeSwiftIdent(c.caseName)}:`)
    } else {
      const bindings = c.fields
        .map((f) => `let ${helpers.escapeSwiftIdent(f.swiftName)}`)
        .join(', ')
      lines.push(
        `        case .${helpers.escapeSwiftIdent(c.caseName)}(${bindings}):`,
      )
    }
    lines.push(
      `            try container.encode("${c.methodName}", forKey: .method)`,
    )
    if (c.actionName !== undefined) {
      lines.push(
        `            try container.encode("${c.actionName}", forKey: .action)`,
      )
    }
    for (const f of c.fields) {
      const ident = helpers.escapeSwiftIdent(f.swiftName)
      const key = `.${ident}`
      if (f.omitEmpty === 'trimmed') {
        lines.push(
          `            if let trimmed = ${ident}?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {`,
        )
        lines.push(
          `                try container.encode(trimmed, forKey: ${key})`,
        )
        lines.push('            }')
      } else if (f.omitEmpty === 'raw') {
        lines.push(`            if let ${ident}, !${ident}.isEmpty {`)
        lines.push(
          `                try container.encode(${ident}, forKey: ${key})`,
        )
        lines.push('            }')
      } else if (f.omitWhen !== undefined) {
        lines.push(`            if ${ident} != ${f.omitWhen} {`)
        lines.push(
          `                try container.encode(${ident}, forKey: ${key})`,
        )
        lines.push('            }')
      } else if (f.isRequired && f.isNullable) {
        lines.push(`            if let ${ident} {`)
        lines.push(
          `                try container.encode(${ident}, forKey: ${key})`,
        )
        lines.push('            } else {')
        lines.push(`                try container.encodeNil(forKey: ${key})`)
        lines.push('            }')
      } else if (f.isOptional) {
        lines.push(
          `            try container.encodeIfPresent(${ident}, forKey: ${key})`,
        )
      } else {
        lines.push(`            try container.encode(${ident}, forKey: ${key})`)
      }
    }
  }
  lines.push('        }')
  lines.push('    }')
  lines.push('}')
  return lines.join('\n')
}

export function renderWorkspaceStagePaths(emitPublic: boolean): string {
  const access = emitPublic ? 'public ' : ''
  return [
    `${access}enum WorkspaceStagePaths: Sendable, Equatable, Encodable {`,
    '    case all',
    '    case paths([String])',
    '',
    '    public func encode(to encoder: Encoder) throws {',
    '        var container = encoder.singleValueContainer()',
    '        switch self {',
    '        case .all:',
    '            try container.encode("all")',
    '        case .paths(let list):',
    '            try container.encode(list)',
    '        }',
    '    }',
    '}',
  ].join('\n')
}

export function renderBridgeRpcClientHostProtocol(): string {
  return [
    'public protocol BridgeRPCClientHost {',
    '    nonisolated var rpcClient: BridgeClient { get }',
    '}',
    '',
    'extension BridgeClient: BridgeRPCClientHost {',
    '    public nonisolated var rpcClient: BridgeClient { self }',
    '}',
  ].join('\n')
}

function resolveContractReturnType(
  scopeKey: string,
  methodName: string,
  resultSchema: z.ZodType | undefined,
  sharedModels: Record<string, z.ZodType>,
  helpers: RpcTypeResolverHelpers,
): string {
  if (!resultSchema) {
    throw new Error(
      `Missing result schema for ${scopeKey}.${methodName}; declare returnType on swift metadata`,
    )
  }
  if (resultSchema instanceof z.ZodVoid) {
    return 'Void'
  }
  const root = z.toJSONSchema(
    z.object({
      ...sharedModels,
      __res: resultSchema,
    }),
    { io: 'input', unrepresentable: 'any' },
  ) as JsonSchema
  const resSchema = root.properties?.__res
  if (!resSchema) {
    throw new Error(
      `Could not resolve result JSON Schema for ${scopeKey}.${methodName}`,
    )
  }
  const isRequired = (root.required ?? []).includes('__res')
  const resolved = helpers.resolveSwiftType(resSchema)
  if (!isRequired && !resolved.swiftType.endsWith('?')) {
    return `${resolved.swiftType}?`
  }
  return resolved.swiftType
}

function normalizeTopLevelSwiftType(swiftType: string): string {
  return swiftType.replaceAll('VelaProtocol.', '')
}

function deriveDefaultSwiftName(
  scopeKey: ClientHostScope,
  caseName: string,
): string {
  if (scopeKey === 'workspace') return `workspace${capitalize(caseName)}`
  if (scopeKey === 'usage') return `usage${capitalize(caseName)}`
  return caseName
}

function applyProjectsSlugConvention(
  field: RpcCaseField,
  meta: SwiftClientBindingMeta | undefined,
): { paramName: string; swiftType: string; defaultExpr: string | undefined } {
  const baseType = normalizeTopLevelSwiftType(field.swiftType)
  if (field.swiftName === 'projectSlug') {
    if (meta?.optionalSlug) {
      return {
        paramName: 'slug',
        swiftType: baseType,
        defaultExpr: field.defaultExpr,
      }
    }
    return { paramName: 'slug', swiftType: 'String', defaultExpr: undefined }
  }
  if (field.swiftName === 'fromProjectSlug') {
    return {
      paramName: 'fromSlug',
      swiftType: 'String',
      defaultExpr: undefined,
    }
  }
  if (field.swiftName === 'toProjectSlug') {
    return { paramName: 'toSlug', swiftType: 'String', defaultExpr: undefined }
  }
  if (field.swiftName === 'projectSlugA') {
    return {
      paramName: 'slugA',
      swiftType: baseType,
      defaultExpr: field.defaultExpr,
    }
  }
  if (field.swiftName === 'projectSlugB') {
    return {
      paramName: 'slugB',
      swiftType: baseType,
      defaultExpr: field.defaultExpr,
    }
  }
  return {
    paramName: field.swiftName,
    swiftType: baseType,
    defaultExpr: field.defaultExpr,
  }
}

function renderClientBindingMethod(
  scopeKey: ClientHostScope,
  requestTypeName: string,
  rpcCase: ParsedRpcCase,
  sharedModels: Record<string, z.ZodType>,
  defs: Record<string, JsonSchema>,
  helpers: RpcTypeResolverHelpers,
): string {
  const meta = rpcCase.swiftBinding === false ? undefined : rpcCase.swiftBinding
  const swiftName =
    meta?.name ?? deriveDefaultSwiftName(scopeKey, rpcCase.caseName)
  const returnType =
    meta?.returnType ??
    resolveContractReturnType(
      scopeKey,
      rpcCase.methodName,
      rpcCase.resultSchema,
      sharedModels,
      helpers,
    )

  const sigParams: string[] = []
  const payloadArgs: string[] = []

  if (meta?.unwrapInput) {
    const inputField = rpcCase.fields.find((f) => f.swiftName === 'input')
    if (!inputField) {
      throw new Error(
        `swift.unwrapInput on ${scopeKey}.${rpcCase.caseName} requires an 'input' field`,
      )
    }
    const structName = normalizeTopLevelSwiftType(inputField.swiftType).replace(
      /\?$/,
      '',
    )
    const structSchema = defs[structName]
    if (!structSchema) {
      throw new Error(
        `swift.unwrapInput on ${scopeKey}.${rpcCase.caseName} could not find $def '${structName}'`,
      )
    }
    const structFields = helpers.buildFields(structName, structSchema)
    const structArgs: string[] = []
    for (const f of structFields) {
      const paramIdent = helpers.escapeSwiftIdent(f.swiftName)
      const swiftType = normalizeTopLevelSwiftType(
        meta.paramTypes?.[f.swiftName] ?? f.swiftType,
      )
      const overrideDefault = meta.paramDefaults?.[f.swiftName]
      const def =
        overrideDefault === null
          ? ''
          : overrideDefault !== undefined
            ? ` = ${overrideDefault}`
            : f.defaultExpr !== undefined
              ? ` = ${f.defaultExpr}`
              : ''
      sigParams.push(`${paramIdent}: ${swiftType}${def}`)
      structArgs.push(
        `${f.swiftName}: ${meta.paramForwards?.[f.swiftName] ?? paramIdent}`,
      )
    }
    payloadArgs.push(`input: ${structName}(${structArgs.join(', ')})`)
  } else {
    const fixedArgs = meta?.fixedArgs ?? {}
    const excluded = new Set(meta?.excludeParams ?? [])
    const fieldNames = new Set(rpcCase.fields.map((f) => f.swiftName))
    for (const fixedKey of Object.keys(fixedArgs)) {
      if (!fieldNames.has(fixedKey)) {
        throw new Error(
          `swift.fixedArgs on ${scopeKey}.${rpcCase.caseName} references unknown field '${fixedKey}'`,
        )
      }
    }
    let exposedIdx = 0
    for (const f of rpcCase.fields) {
      if (Object.hasOwn(fixedArgs, f.swiftName)) {
        payloadArgs.push(
          `${helpers.escapeSwiftIdent(f.swiftName)}: ${fixedArgs[f.swiftName]!}`,
        )
        continue
      }
      if (excluded.has(f.swiftName)) continue

      const base =
        scopeKey === 'projects'
          ? applyProjectsSlugConvention(f, meta)
          : {
              paramName: f.swiftName,
              swiftType: normalizeTopLevelSwiftType(f.swiftType),
              defaultExpr: f.defaultExpr,
            }
      const paramName = meta?.paramRenames?.[f.swiftName] ?? base.paramName
      const paramIdent = helpers.escapeSwiftIdent(paramName)
      const labelPrefix =
        exposedIdx === 0 && meta?.unlabeledFirstParam
          ? `_ ${paramIdent}`
          : paramIdent
      const swiftType = normalizeTopLevelSwiftType(
        meta?.paramTypes?.[f.swiftName] ?? base.swiftType,
      )
      const overrideDefault = meta?.paramDefaults?.[f.swiftName]
      const def =
        overrideDefault === null
          ? ''
          : overrideDefault !== undefined
            ? ` = ${overrideDefault}`
            : base.defaultExpr !== undefined
              ? ` = ${base.defaultExpr}`
              : ''
      sigParams.push(`${labelPrefix}: ${swiftType}${def}`)
      const forwardExpr = meta?.paramForwards?.[f.swiftName] ?? paramIdent
      payloadArgs.push(
        `${helpers.escapeSwiftIdent(f.swiftName)}: ${forwardExpr}`,
      )
      exposedIdx += 1
    }
  }

  if (meta?.timeoutParamDefault !== undefined) {
    sigParams.push(`timeoutSeconds: Double = ${meta.timeoutParamDefault}`)
  }

  const lines: string[] = []
  if (meta?.discardableResult) {
    lines.push('    @discardableResult')
  }
  const returnClause = returnType === 'Void' ? '' : ` -> ${returnType}`
  if (sigParams.length <= 2) {
    lines.push(
      `    func ${swiftName}(${sigParams.join(', ')}) async throws${returnClause} {`,
    )
  } else {
    lines.push(`    func ${swiftName}(`)
    sigParams.forEach((param, idx) => {
      lines.push(`        ${param}${idx < sigParams.length - 1 ? ',' : ''}`)
    })
    lines.push(`    ) async throws${returnClause} {`)
  }

  const payloadExpr =
    payloadArgs.length === 0
      ? `GeneratedProtocol.${requestTypeName}.${helpers.escapeSwiftIdent(rpcCase.caseName)}`
      : `GeneratedProtocol.${requestTypeName}.${helpers.escapeSwiftIdent(rpcCase.caseName)}(${payloadArgs.join(', ')})`

  const timeoutArg =
    meta?.timeoutParamDefault !== undefined
      ? ', timeoutSeconds: timeoutSeconds'
      : meta?.timeoutSeconds !== undefined
        ? `, timeoutSeconds: ${meta.timeoutSeconds}`
        : ''
  const waitArg = meta?.waitForReconnect ? ', waitForReconnect: true' : ''

  if (returnType === 'Void') {
    lines.push(
      `        try await rpcClient.sendVoidRequest(scope: .${scopeKey}, payload: ${payloadExpr}${timeoutArg}${waitArg})`,
    )
  } else {
    lines.push(
      `        try await rpcClient.sendRequest(scope: .${scopeKey}, payload: ${payloadExpr}, as: ${returnType}.self${timeoutArg}${waitArg})`,
    )
  }
  lines.push('    }')
  return lines.join('\n')
}

export function renderClientHostExtension(
  scopeKey: ClientHostScope,
  requestTypeName: string,
  cases: readonly ParsedRpcCase[],
  sharedModels: Record<string, z.ZodType>,
  defs: Record<string, JsonSchema>,
  helpers: RpcTypeResolverHelpers,
): string {
  const methods = cases
    .filter((rpcCase) => rpcCase.swiftBinding !== false)
    .map((rpcCase) =>
      renderClientBindingMethod(
        scopeKey,
        requestTypeName,
        rpcCase,
        sharedModels,
        defs,
        helpers,
      ),
    )
  return `public extension BridgeRPCClientHost {\n${methods.join('\n\n')}\n}`
}
