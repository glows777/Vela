/**
 * Typed Swift RPC request enum & `BridgeRPCClientHost` method-binding generator
 * driven directly from Zod v4 `HOST_PROTOCOL_CONTRACTS`.
 */

import { z } from 'zod'
import { isBridgeExposed } from '../apps/desktop/src/shared/protocol/methods.ts'
import {
  BRIDGE_EXCLUDED_FIELDS,
  BRIDGE_EXCLUDED_SUBACTIONS,
  CLIENT_METHOD_BINDINGS,
  type ClientMethodBindingSpec,
  RPC_FIELD_OVERRIDES,
  type RpcFieldEncodingRule,
  SWIFT_EXCLUDED_METHODS,
} from './host-protocol-swift-config.ts'

export type JsonSchema = {
  type?: string | string[]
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
}

export interface RpcTypeResolverHelpers {
  escapeSwiftIdent: (name: string) => string
  toCamelCase: (raw: string) => string
  resolveSwiftType: (
    schema: JsonSchema,
    jsonFieldName?: string,
  ) => { swiftType: string; isNullable: boolean }
}

interface RpcCaseField {
  jsonName: string
  swiftName: string
  swiftType: string
  isOptional: boolean
  isRequired: boolean
  isNullable: boolean
  defaultExpr?: string
  rule?: RpcFieldEncodingRule
}

export interface ParsedRpcCase {
  caseName: string
  methodName: string
  actionName?: string
  fields: RpcCaseField[]
  resultSchema?: z.ZodType
}

function capitalize(raw: string): string {
  return raw.length > 0 ? raw[0]!.toUpperCase() + raw.slice(1) : raw
}

function parseVariantFields(
  requestTypeName: string,
  scopeKey: string,
  caseName: string,
  variantSchema: JsonSchema,
  helpers: RpcTypeResolverHelpers,
  skipActionDiscriminator: boolean,
): RpcCaseField[] {
  const properties = variantSchema.properties ?? {}
  const required = new Set(variantSchema.required ?? [])
  const excludedFields = BRIDGE_EXCLUDED_FIELDS[scopeKey]
  const fields: RpcCaseField[] = []

  for (const [jsonName, propSchema] of Object.entries(properties)) {
    if (
      jsonName === 'method' ||
      (skipActionDiscriminator && jsonName === 'action')
    ) {
      continue
    }
    if (excludedFields?.has(`${caseName}.${jsonName}`)) continue

    const rule =
      RPC_FIELD_OVERRIDES[`${requestTypeName}.${caseName}.${jsonName}`]
    const isRequiredRaw = required.has(jsonName)

    let swiftType: string
    let isNullable = false
    let isOptional: boolean

    if (rule?.swiftType) {
      swiftType = rule.swiftType
      isOptional =
        rule.isOptional !== undefined
          ? rule.isOptional
          : swiftType.endsWith('?')
    } else {
      const resolved = helpers.resolveSwiftType(propSchema, jsonName)
      isNullable = resolved.isNullable
      isOptional =
        rule?.isOptional !== undefined
          ? rule.isOptional
          : !isRequiredRaw || resolved.isNullable
      swiftType =
        isOptional && !resolved.swiftType.endsWith('?')
          ? `${resolved.swiftType}?`
          : resolved.swiftType
    }

    const defaultExpr =
      rule?.defaultExpr !== undefined
        ? rule.defaultExpr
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
      rule,
    })
  }
  return fields
}

export function extractScopeRpcCases(
  scopeKey: string,
  requestTypeName: string,
  methods: Record<
    string,
    {
      readonly exposure: Parameters<typeof isBridgeExposed>[0]
      readonly params: z.ZodType
      readonly result: z.ZodType
    }
  >,
  sharedModels: Record<string, z.ZodType>,
  helpers: RpcTypeResolverHelpers,
): ParsedRpcCase[] {
  const excludedMethods = SWIFT_EXCLUDED_METHODS[scopeKey]
  const exposedEntries = Object.entries(methods).filter(
    ([name, spec]) =>
      isBridgeExposed(spec.exposure) && !excludedMethods?.has(name),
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
  const excludedSubactions = BRIDGE_EXCLUDED_SUBACTIONS[scopeKey]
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
        const actionConst = variant.properties?.action?.const
        if (typeof actionConst !== 'string') {
          throw new Error(
            `Unsupported non-action oneOf variant in ${scopeKey}.${methodName}`,
          )
        }
        if (excludedSubactions?.has(`${methodName}.${actionConst}`)) continue
        const caseName = `${helpers.toCamelCase(methodName)}${capitalize(actionConst)}`
        cases.push({
          caseName,
          methodName,
          actionName: actionConst,
          fields: parseVariantFields(
            requestTypeName,
            scopeKey,
            caseName,
            variant,
            helpers,
            true,
          ),
          resultSchema: spec.result,
        })
      }
      continue
    }

    const caseName = helpers.toCamelCase(methodName)
    cases.push({
      caseName,
      methodName,
      fields: parseVariantFields(
        requestTypeName,
        scopeKey,
        caseName,
        schema,
        helpers,
        false,
      ),
      resultSchema: spec.result,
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
      if (f.rule?.omitEmptyTrimmedString) {
        lines.push(
          `            if let trimmed = ${ident}?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {`,
        )
        lines.push(
          `                try container.encode(trimmed, forKey: ${key})`,
        )
        lines.push('            }')
      } else if (f.rule?.omitEmptyString) {
        lines.push(`            if let ${ident}, !${ident}.isEmpty {`)
        lines.push(
          `                try container.encode(${ident}, forKey: ${key})`,
        )
        lines.push('            }')
      } else if (f.rule?.omitWhenEqualTo !== undefined) {
        lines.push(`            if ${ident} != ${f.rule.omitWhenEqualTo} {`)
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
      `Missing result schema for ${scopeKey}.${methodName}; specify returnType in CLIENT_METHOD_BINDINGS`,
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

function renderClientBindingMethod(
  scopeKey: 'bridge' | 'workspace' | 'usage' | 'herdr' | 'projects',
  requestTypeName: string,
  spec: ClientMethodBindingSpec,
  caseMap: Map<string, ParsedRpcCase>,
  sharedModels: Record<string, z.ZodType>,
  helpers: RpcTypeResolverHelpers,
): string {
  const rpcCase = caseMap.get(spec.requestCase)
  if (!rpcCase) {
    throw new Error(
      `CLIENT_METHOD_BINDINGS.${scopeKey} references unknown requestCase '${spec.requestCase}'`,
    )
  }
  const fieldMap = new Map(rpcCase.fields.map((f) => [f.swiftName, f]))
  const returnType =
    spec.returnType ??
    resolveContractReturnType(
      scopeKey,
      rpcCase.methodName,
      rpcCase.resultSchema,
      sharedModels,
      helpers,
    )

  const sigParams: string[] = []
  const payloadArgs: string[] = []

  if (spec.wrapInputStruct) {
    if (!fieldMap.has('input')) {
      throw new Error(
        `CLIENT_METHOD_BINDINGS.${scopeKey}.${spec.swiftName} sets wrapInputStruct but case '${spec.requestCase}' has no 'input' field`,
      )
    }
    const structArgs: string[] = []
    for (const p of spec.params ?? []) {
      const paramIdent = helpers.escapeSwiftIdent(p.name)
      const labelPrefix =
        p.label === '_'
          ? `_ ${paramIdent}`
          : p.label && p.label !== p.name
            ? `${p.label} ${paramIdent}`
            : paramIdent
      const swiftType = p.swiftType
      if (!swiftType) {
        throw new Error(
          `wrapInputStruct param '${p.name}' on ${spec.swiftName} requires swiftType`,
        )
      }
      const def =
        p.defaultExpr !== undefined && p.defaultExpr !== null
          ? ` = ${p.defaultExpr}`
          : ''
      sigParams.push(`${labelPrefix}: ${swiftType}${def}`)
      const targetField = p.caseField ?? p.name
      structArgs.push(`${targetField}: ${p.forwardExpr ?? paramIdent}`)
    }
    payloadArgs.push(`input: ${spec.wrapInputStruct}(${structArgs.join(', ')})`)
  } else if (spec.params) {
    const provided = new Map<string, string>()
    for (const p of spec.params) {
      const targetField = p.caseField ?? p.name
      const caseField = fieldMap.get(targetField)
      if (!caseField) {
        throw new Error(
          `CLIENT_METHOD_BINDINGS.${scopeKey}.${spec.swiftName} references unknown field '${targetField}' on ${requestTypeName}.${spec.requestCase}`,
        )
      }
      const paramIdent = helpers.escapeSwiftIdent(p.name)
      const labelPrefix =
        p.label === '_'
          ? `_ ${paramIdent}`
          : p.label && p.label !== p.name
            ? `${p.label} ${paramIdent}`
            : paramIdent
      const swiftType = normalizeTopLevelSwiftType(
        p.swiftType ?? caseField.swiftType,
      )
      const def =
        p.defaultExpr === null
          ? ''
          : p.defaultExpr !== undefined
            ? ` = ${p.defaultExpr}`
            : caseField.defaultExpr !== undefined
              ? ` = ${caseField.defaultExpr}`
              : ''
      sigParams.push(`${labelPrefix}: ${swiftType}${def}`)
      provided.set(targetField, p.forwardExpr ?? paramIdent)
    }
    if (spec.fixedCaseArgs) {
      for (const [k, expr] of Object.entries(spec.fixedCaseArgs)) {
        if (!fieldMap.has(k)) {
          throw new Error(
            `CLIENT_METHOD_BINDINGS.${scopeKey}.${spec.swiftName} fixedCaseArgs references unknown field '${k}'`,
          )
        }
        provided.set(k, expr)
      }
    }
    for (const f of rpcCase.fields) {
      const expr = provided.get(f.swiftName)
      if (expr !== undefined) {
        payloadArgs.push(`${helpers.escapeSwiftIdent(f.swiftName)}: ${expr}`)
      }
    }
  } else {
    for (const f of rpcCase.fields) {
      const ident = helpers.escapeSwiftIdent(f.swiftName)
      const swiftType = normalizeTopLevelSwiftType(f.swiftType)
      const def = f.defaultExpr !== undefined ? ` = ${f.defaultExpr}` : ''
      sigParams.push(`${ident}: ${swiftType}${def}`)
      payloadArgs.push(`${ident}: ${ident}`)
    }
  }

  if (spec.timeoutParamDefault !== undefined) {
    sigParams.push(`timeoutSeconds: Double = ${spec.timeoutParamDefault}`)
  }

  const lines: string[] = []
  if (spec.discardableResult) {
    lines.push('    @discardableResult')
  }
  const returnClause = returnType === 'Void' ? '' : ` -> ${returnType}`
  if (sigParams.length <= 2) {
    lines.push(
      `    func ${spec.swiftName}(${sigParams.join(', ')}) async throws${returnClause} {`,
    )
  } else {
    lines.push(`    func ${spec.swiftName}(`)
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
    spec.timeoutParamDefault !== undefined
      ? ', timeoutSeconds: timeoutSeconds'
      : spec.timeoutSeconds !== undefined
        ? `, timeoutSeconds: ${spec.timeoutSeconds}`
        : ''
  const waitArg = spec.waitForReconnect ? ', waitForReconnect: true' : ''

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
  scopeKey: 'bridge' | 'workspace' | 'usage' | 'herdr' | 'projects',
  requestTypeName: string,
  cases: readonly ParsedRpcCase[],
  sharedModels: Record<string, z.ZodType>,
  helpers: RpcTypeResolverHelpers,
): string {
  const bindings = CLIENT_METHOD_BINDINGS[scopeKey]
  const caseMap = new Map(cases.map((c) => [c.caseName, c]))
  const methods = bindings.map((spec) =>
    renderClientBindingMethod(
      scopeKey,
      requestTypeName,
      spec,
      caseMap,
      sharedModels,
      helpers,
    ),
  )
  return `public extension BridgeRPCClientHost {\n${methods.join('\n\n')}\n}`
}
