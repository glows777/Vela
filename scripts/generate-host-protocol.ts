/**
 * Deterministic Swift protocol generator driven by Zod v4 `z.toJSONSchema()`.
 * Usage:
 *   bun scripts/generate-host-protocol.ts          # write *.generated.swift
 *   bun scripts/generate-host-protocol.ts --check  # fail non-zero on drift
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import {
  CANONICAL_PROTOCOL_MODELS,
  HOST_PROTOCOL_CONTRACTS,
} from '../apps/desktop/src/shared/protocol/index.ts'
import { isBridgeExposed } from '../apps/desktop/src/shared/protocol/methods.ts'
import {
  extractScopeRpcCases,
  type JsonSchema,
  renderBridgeRpcClientHostProtocol,
  renderClientHostExtension,
  renderScopeRequestEnum,
  renderWorkspaceStagePaths,
} from './host-protocol-rpc-codegen.ts'
import {
  ENUM_CASE_OVERRIDES,
  STRUCT_FIELD_TYPE_OVERRIDES,
  STRUCT_INIT_DEFAULTS,
  SWIFT_EXCLUDED_METHODS,
  SWIFT_EXCLUDED_MODELS,
  SWIFT_KEYWORDS,
  TIMESTAMP_INT64_FIELDS,
  UNLABELED_SINGLE_PAYLOAD_ENUMS,
} from './host-protocol-swift-config.ts'

const ROOT = resolve(import.meta.dir, '..')
const GENERATED_DIR = resolve(
  ROOT,
  'apps/mobile/Packages/VelaMobile/Sources/VelaProtocol/Generated',
)

type SwiftField = {
  jsonName: string
  swiftName: string
  swiftType: string
  isOptional: boolean
  isNullable: boolean
  isRequired: boolean
  defaultExpr?: string
}

function escapeSwiftIdent(name: string): string {
  return SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name
}

function toCamelCase(raw: string): string {
  const parts = raw.split(/[-_]+/).filter(Boolean)
  if (parts.length === 0) return raw
  return parts
    .map((part, idx) =>
      idx === 0
        ? part[0]!.toLowerCase() + part.slice(1)
        : part[0]!.toUpperCase() + part.slice(1),
    )
    .join('')
}

function enumCaseName(typeName: string, rawValue: string): string {
  const override = ENUM_CASE_OVERRIDES[typeName]?.[rawValue]
  if (override) return override
  return toCamelCase(rawValue)
}

function unwrapNullable(schema: JsonSchema): {
  inner: JsonSchema
  nullable: boolean
} {
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((t) => t !== 'null')
    if (nonNull.length === 1 && schema.type.includes('null')) {
      return {
        inner: { ...schema, type: nonNull[0] },
        nullable: true,
      }
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const nonNull = schema.anyOf.filter((entry) => entry.type !== 'null')
    const hasNull = schema.anyOf.some((entry) => entry.type === 'null')
    if (hasNull && nonNull.length === 1) {
      return { inner: nonNull[0]!, nullable: true }
    }
  }
  return { inner: schema, nullable: false }
}

function isEmptyAnySchema(schema: JsonSchema): boolean {
  return (
    schema.type === undefined &&
    schema.$ref === undefined &&
    schema.oneOf === undefined &&
    schema.anyOf === undefined &&
    schema.enum === undefined &&
    schema.const === undefined &&
    schema.properties === undefined
  )
}

function resolveSwiftType(
  schema: JsonSchema,
  jsonFieldName?: string,
): { swiftType: string; isNullable: boolean } {
  const { inner, nullable } = unwrapNullable(schema)
  if (inner.$ref) {
    const prefix = '#/$defs/'
    const name = inner.$ref.startsWith(prefix)
      ? inner.$ref.slice(prefix.length)
      : inner.$ref
    return {
      swiftType: nullable ? `${name}?` : name,
      isNullable: nullable,
    }
  }
  if (isEmptyAnySchema(inner)) {
    return {
      swiftType: nullable ? 'AnyJSON?' : 'AnyJSON',
      isNullable: nullable,
    }
  }
  if (inner.type === 'string') {
    return {
      swiftType: nullable ? 'String?' : 'String',
      isNullable: nullable,
    }
  }
  if (inner.type === 'boolean') {
    return {
      swiftType: nullable ? 'Bool?' : 'Bool',
      isNullable: nullable,
    }
  }
  if (inner.type === 'integer') {
    const base =
      jsonFieldName && TIMESTAMP_INT64_FIELDS.has(jsonFieldName)
        ? 'Int64'
        : 'Int'
    return {
      swiftType: nullable ? `${base}?` : base,
      isNullable: nullable,
    }
  }
  if (inner.type === 'number') {
    return {
      swiftType: nullable ? 'Double?' : 'Double',
      isNullable: nullable,
    }
  }
  if (inner.type === 'array' && inner.items) {
    const item = resolveSwiftType(inner.items)
    const base = `[${item.swiftType}]`
    return {
      swiftType: nullable ? `${base}?` : base,
      isNullable: nullable,
    }
  }
  if (
    inner.type === 'object' &&
    inner.additionalProperties &&
    typeof inner.additionalProperties === 'object'
  ) {
    const val = resolveSwiftType(inner.additionalProperties)
    const base = `[String: ${val.swiftType}]`
    return {
      swiftType: nullable ? `${base}?` : base,
      isNullable: nullable,
    }
  }
  throw new Error(
    `Unsupported JSON Schema node for ${jsonFieldName ?? '<anonymous>'}: ${JSON.stringify(schema)}`,
  )
}

function buildFields(typeName: string, schema: JsonSchema): SwiftField[] {
  const properties = schema.properties ?? {}
  const required = new Set(schema.required ?? [])
  const defaultOverrides = STRUCT_INIT_DEFAULTS[typeName] ?? {}
  const fieldTypeOverrides = STRUCT_FIELD_TYPE_OVERRIDES[typeName] ?? {}
  const fields: SwiftField[] = []
  for (const [jsonName, propSchema] of Object.entries(properties)) {
    const typeOverride = fieldTypeOverrides[jsonName]
    const isRequired =
      typeOverride?.isRequired !== undefined
        ? typeOverride.isRequired
        : required.has(jsonName)
    let swiftType: string
    let isNullable = false
    let isOptional: boolean
    if (typeOverride) {
      swiftType = typeOverride.swiftType
      isOptional =
        typeOverride.isOptional !== undefined
          ? typeOverride.isOptional
          : swiftType.endsWith('?')
    } else {
      const resolved = resolveSwiftType(propSchema, jsonName)
      isNullable = resolved.isNullable
      isOptional = !isRequired || resolved.isNullable
      swiftType =
        isOptional && !resolved.swiftType.endsWith('?')
          ? `${resolved.swiftType}?`
          : resolved.swiftType
    }
    const swiftName = toCamelCase(jsonName)
    const defaultExpr =
      defaultOverrides[jsonName] ?? (isOptional ? 'nil' : undefined)
    fields.push({
      jsonName,
      swiftName,
      swiftType,
      isOptional,
      isNullable,
      isRequired,
      defaultExpr,
    })
  }
  return fields
}

function renderStringEnum(
  typeName: string,
  values: string[],
  emitPublic: boolean,
): string {
  const access = emitPublic ? 'public ' : ''
  const lines: string[] = [
    `${access}enum ${typeName}: String, Codable, Sendable, Equatable {`,
  ]
  for (const raw of values) {
    const caseName = escapeSwiftIdent(enumCaseName(typeName, raw))
    if (caseName === raw) {
      lines.push(`    case ${caseName}`)
    } else {
      lines.push(`    case ${caseName} = "${raw}"`)
    }
  }
  lines.push('}')
  return lines.join('\n')
}

function renderStruct(
  typeName: string,
  schema: JsonSchema,
  emitPublic: boolean,
): string {
  const fields = buildFields(typeName, schema)
  const access = emitPublic ? 'public ' : ''
  const lines: string[] = [
    `${access}struct ${typeName}: Codable, Sendable, Equatable {`,
  ]
  for (const f of fields) {
    lines.push(
      `    public var ${escapeSwiftIdent(f.swiftName)}: ${f.swiftType}`,
    )
  }

  // Emit init ordered with required-non-default parameters first when needed,
  // or preserving declaration order with explicit defaults.
  if (fields.length > 0) {
    lines.push('')
    lines.push('    public init(')
    fields.forEach((f, idx) => {
      const comma = idx < fields.length - 1 ? ',' : ''
      const def = f.defaultExpr !== undefined ? ` = ${f.defaultExpr}` : ''
      lines.push(
        `        ${escapeSwiftIdent(f.swiftName)}: ${f.swiftType}${def}${comma}`,
      )
    })
    lines.push('    ) {')
    for (const f of fields) {
      const ident = escapeSwiftIdent(f.swiftName)
      lines.push(`        self.${ident} = ${ident}`)
    }
    lines.push('    }')
  }

  const needsCodingKeys = fields.some((f) => f.swiftName !== f.jsonName)
  const hasRequiredNullable = fields.some((f) => f.isRequired && f.isNullable)

  if (needsCodingKeys || hasRequiredNullable) {
    lines.push('')
    lines.push('    enum CodingKeys: String, CodingKey {')
    for (const f of fields) {
      const ident = escapeSwiftIdent(f.swiftName)
      if (f.swiftName === f.jsonName) {
        lines.push(`        case ${ident}`)
      } else {
        lines.push(`        case ${ident} = "${f.jsonName}"`)
      }
    }
    lines.push('    }')
  }

  if (hasRequiredNullable) {
    lines.push('')
    lines.push('    public func encode(to encoder: Encoder) throws {')
    lines.push(
      '        var container = encoder.container(keyedBy: CodingKeys.self)',
    )
    for (const f of fields) {
      const ident = escapeSwiftIdent(f.swiftName)
      if (!f.isRequired) {
        lines.push(
          `        try container.encodeIfPresent(${ident}, forKey: .${f.swiftName})`,
        )
      } else {
        lines.push(
          `        try container.encode(${ident}, forKey: .${f.swiftName})`,
        )
      }
    }
    lines.push('    }')
  }

  lines.push('}')
  return lines.join('\n')
}

function findDiscriminator(variants: JsonSchema[]): {
  key: string
  kind: 'string' | 'boolean'
} {
  const firstProps = variants[0]?.properties ?? {}
  for (const [key, propSchema] of Object.entries(firstProps)) {
    if (propSchema.const === undefined) continue
    if (
      variants.every(
        (v) =>
          v.properties?.[key]?.const !== undefined &&
          typeof v.properties[key]?.const === typeof propSchema.const,
      )
    ) {
      return {
        key,
        kind: typeof propSchema.const === 'boolean' ? 'boolean' : 'string',
      }
    }
  }
  throw new Error(
    `Could not determine discriminator for union variants: ${JSON.stringify(variants)}`,
  )
}

function renderDiscriminatedUnion(
  typeName: string,
  variants: JsonSchema[],
  emitPublic: boolean,
): string {
  const disc = findDiscriminator(variants)
  const unlabeled = UNLABELED_SINGLE_PAYLOAD_ENUMS.has(typeName)

  const allKeySet = new Map<string, string>()
  allKeySet.set(toCamelCase(disc.key), disc.key)
  type VariantInfo = {
    rawConst: string | boolean
    caseName: string
    payloadFields: SwiftField[]
  }
  const parsedVariants: VariantInfo[] = variants.map((variant) => {
    const rawConst = variant.properties![disc.key]!.const as string | boolean
    const caseName = enumCaseName(typeName, String(rawConst))
    const allFields = buildFields(typeName, variant).filter(
      (f) => f.jsonName !== disc.key,
    )
    for (const f of allFields) {
      allKeySet.set(f.swiftName, f.jsonName)
    }
    return { rawConst, caseName, payloadFields: allFields }
  })

  const access = emitPublic ? 'public ' : ''
  const lines: string[] = [
    `${access}enum ${typeName}: Codable, Sendable, Equatable {`,
  ]
  for (const v of parsedVariants) {
    if (v.payloadFields.length === 0) {
      lines.push(`    case ${escapeSwiftIdent(v.caseName)}`)
    } else if (unlabeled && v.payloadFields.length === 1) {
      lines.push(
        `    case ${escapeSwiftIdent(v.caseName)}(${v.payloadFields[0]!.swiftType})`,
      )
    } else {
      const params = v.payloadFields
        .map((f) => `${f.swiftName}: ${f.swiftType}`)
        .join(', ')
      lines.push(`    case ${escapeSwiftIdent(v.caseName)}(${params})`)
    }
  }

  lines.push('')
  lines.push('    enum CodingKeys: String, CodingKey {')
  for (const [swiftName, jsonName] of allKeySet.entries()) {
    const ident = escapeSwiftIdent(swiftName)
    if (swiftName === jsonName) {
      lines.push(`        case ${ident}`)
    } else {
      lines.push(`        case ${ident} = "${jsonName}"`)
    }
  }
  lines.push('    }')

  const discIdent = escapeSwiftIdent(toCamelCase(disc.key))
  lines.push('')
  lines.push('    public init(from decoder: Decoder) throws {')
  lines.push(
    '        let container = try decoder.container(keyedBy: CodingKeys.self)',
  )

  if (disc.kind === 'boolean') {
    lines.push(
      `        let ${discIdent} = try container.decode(Bool.self, forKey: .${discIdent})`,
    )
    const trueVar = parsedVariants.find((v) => v.rawConst === true)!
    const falseVar = parsedVariants.find((v) => v.rawConst === false)!
    lines.push(`        if ${discIdent} {`)
    lines.push(renderDecodeAssignment(trueVar, unlabeled, '            '))
    lines.push('        } else {')
    lines.push(renderDecodeAssignment(falseVar, unlabeled, '            '))
    lines.push('        }')
  } else {
    lines.push(
      `        let ${discIdent} = try container.decode(String.self, forKey: .${discIdent})`,
    )
    lines.push(`        switch ${discIdent} {`)
    for (const v of parsedVariants) {
      lines.push(`        case "${String(v.rawConst)}":`)
      lines.push(renderDecodeAssignment(v, unlabeled, '            '))
    }
    lines.push('        default:')
    lines.push('            throw DecodingError.dataCorruptedError(')
    lines.push(`                forKey: .${discIdent},`)
    lines.push('                in: container,')
    lines.push(
      `                debugDescription: "Unknown ${typeName} ${disc.key} '\\(${discIdent})'"`,
    )
    lines.push('            )')
    lines.push('        }')
  }
  lines.push('    }')

  lines.push('')
  lines.push('    public func encode(to encoder: Encoder) throws {')
  lines.push(
    '        var container = encoder.container(keyedBy: CodingKeys.self)',
  )
  lines.push('        switch self {')
  for (const v of parsedVariants) {
    if (v.payloadFields.length === 0) {
      lines.push(`        case .${escapeSwiftIdent(v.caseName)}:`)
    } else if (unlabeled && v.payloadFields.length === 1) {
      lines.push(
        `        case .${escapeSwiftIdent(v.caseName)}(let ${v.payloadFields[0]!.swiftName}):`,
      )
    } else {
      const bindings = v.payloadFields
        .map((f) => `let ${f.swiftName}`)
        .join(', ')
      lines.push(`        case .${escapeSwiftIdent(v.caseName)}(${bindings}):`)
    }
    if (disc.kind === 'boolean') {
      lines.push(
        `            try container.encode(${String(v.rawConst)}, forKey: .${discIdent})`,
      )
    } else {
      lines.push(
        `            try container.encode("${String(v.rawConst)}", forKey: .${discIdent})`,
      )
    }
    for (const f of v.payloadFields) {
      const ident = escapeSwiftIdent(f.swiftName)
      if (!f.isRequired) {
        lines.push(
          `            try container.encodeIfPresent(${ident}, forKey: .${f.swiftName})`,
        )
      } else {
        lines.push(
          `            try container.encode(${ident}, forKey: .${f.swiftName})`,
        )
      }
    }
  }
  lines.push('        }')
  lines.push('    }')
  lines.push('}')
  return lines.join('\n')
}

function renderDecodeAssignment(
  variant: {
    caseName: string
    payloadFields: SwiftField[]
  },
  unlabeled: boolean,
  indent: string,
): string {
  if (variant.payloadFields.length === 0) {
    return `${indent}self = .${escapeSwiftIdent(variant.caseName)}`
  }
  const args = variant.payloadFields.map((f) => {
    const baseType = f.swiftType.endsWith('?')
      ? f.swiftType.slice(0, -1)
      : f.swiftType
    const decodeCall = f.isOptional
      ? `try container.decodeIfPresent(${baseType}.self, forKey: .${f.swiftName})`
      : `try container.decode(${baseType}.self, forKey: .${f.swiftName})`
    return unlabeled && variant.payloadFields.length === 1
      ? decodeCall
      : `${f.swiftName}: ${decodeCall}`
  })
  return [
    `${indent}self = .${escapeSwiftIdent(variant.caseName)}(`,
    ...args.map(
      (arg, idx) => `${indent}    ${arg}${idx < args.length - 1 ? ',' : ''}`,
    ),
    `${indent})`,
  ].join('\n')
}

function renderDefinition(
  name: string,
  schema: JsonSchema,
  emitPublic: boolean,
): string {
  if (schema.type === 'string' && Array.isArray(schema.enum)) {
    return renderStringEnum(
      name,
      schema.enum.map((v) => String(v)),
      emitPublic,
    )
  }
  if (schema.type === 'object' && schema.properties) {
    return renderStruct(name, schema, emitPublic)
  }
  if (Array.isArray(schema.oneOf)) {
    return renderDiscriminatedUnion(name, schema.oneOf, emitPublic)
  }
  throw new Error(
    `Unsupported top-level $def schema for ${name}: ${JSON.stringify(schema)}`,
  )
}

function indentBlock(block: string, prefix = '    '): string {
  return block
    .split('\n')
    .map((line) => (line.length > 0 ? `${prefix}${line}` : line))
    .join('\n')
}

function renderRpcMethodEnum(
  typeName: string,
  methods: Record<
    string,
    { readonly exposure: Parameters<typeof isBridgeExposed>[0] }
  >,
  emitPublic: boolean,
): string {
  const exposed = Object.entries(methods)
    .filter(([, spec]) => isBridgeExposed(spec.exposure))
    .map(([name]) => name)
  const access = emitPublic ? 'public ' : ''
  const lines: string[] = [
    `${access}enum ${typeName}: String, Codable, Sendable, Equatable, CaseIterable {`,
  ]
  for (const raw of exposed) {
    const caseName = escapeSwiftIdent(toCamelCase(raw))
    if (caseName === raw) {
      lines.push(`    case ${caseName}`)
    } else {
      lines.push(`    case ${caseName} = "${raw}"`)
    }
  }
  lines.push('}')
  return lines.join('\n')
}

export function generateSwiftFiles(): Array<{ path: string; content: string }> {
  const projectModels = Object.fromEntries(
    Object.entries(HOST_PROTOCOL_CONTRACTS.projects.models).filter(
      ([name]) => !SWIFT_EXCLUDED_MODELS.has(name),
    ),
  )
  const bridgeScopedRoots: Record<string, z.ZodType> = {
    ...HOST_PROTOCOL_CONTRACTS.bridge.models,
    ...HOST_PROTOCOL_CONTRACTS.workspace.models,
    ...projectModels,
    ...HOST_PROTOCOL_CONTRACTS.usage.models,
    // Live Bridge WS push events not returned directly by a single RPC method.
    HerdrLivePreview: HOST_PROTOCOL_CONTRACTS.herdr.models.HerdrLivePreview,
    HerdrStepSummaryUpdate:
      HOST_PROTOCOL_CONTRACTS.herdr.models.HerdrStepSummaryUpdate,
  }
  const excludedHerdrMethods = SWIFT_EXCLUDED_METHODS.herdr
  for (const [name, spec] of Object.entries(
    HOST_PROTOCOL_CONTRACTS.herdr.methods,
  )) {
    if (!isBridgeExposed(spec.exposure) || excludedHerdrMethods?.has(name)) {
      continue
    }
    bridgeScopedRoots[`__herdr_p_${name}`] = spec.params
    bridgeScopedRoots[`__herdr_r_${name}`] = spec.result
  }

  const rootSchema = z.toJSONSchema(z.object(bridgeScopedRoots), {
    io: 'input',
    unrepresentable: 'any',
  }) as JsonSchema
  const defs = rootSchema.$defs ?? {}
  const sortedNames = Object.keys(defs).sort()

  const combined = {
    ...HOST_PROTOCOL_CONTRACTS.bridge.models,
    ...HOST_PROTOCOL_CONTRACTS.workspace.models,
    ...HOST_PROTOCOL_CONTRACTS.herdr.models,
    ...projectModels,
    ...HOST_PROTOCOL_CONTRACTS.usage.models,
    ...CANONICAL_PROTOCOL_MODELS,
  }

  const rpcHelpers = { escapeSwiftIdent, toCamelCase, resolveSwiftType }
  const bridgeCases = extractScopeRpcCases(
    'bridge',
    'BridgeScopeRequest',
    HOST_PROTOCOL_CONTRACTS.bridge.methods,
    combined,
    rpcHelpers,
  )
  const uiCases = extractScopeRpcCases(
    'ui',
    'UIScopeRequest',
    HOST_PROTOCOL_CONTRACTS.ui.methods,
    combined,
    rpcHelpers,
  )
  const workspaceCases = extractScopeRpcCases(
    'workspace',
    'WorkspaceScopeRequest',
    HOST_PROTOCOL_CONTRACTS.workspace.methods,
    combined,
    rpcHelpers,
  )
  const herdrCases = extractScopeRpcCases(
    'herdr',
    'HerdrScopeRequest',
    HOST_PROTOCOL_CONTRACTS.herdr.methods,
    combined,
    rpcHelpers,
  )
  const projectsCases = extractScopeRpcCases(
    'projects',
    'ProjectsScopeRequest',
    HOST_PROTOCOL_CONTRACTS.projects.methods,
    combined,
    rpcHelpers,
  )
  const usageCases = extractScopeRpcCases(
    'usage',
    'UsageScopeRequest',
    HOST_PROTOCOL_CONTRACTS.usage.methods,
    combined,
    rpcHelpers,
  )

  const projectModelSet = new Set(
    Object.keys(HOST_PROTOCOL_CONTRACTS.projects.models),
  )
  const usageModelSet = new Set(
    Object.keys(HOST_PROTOCOL_CONTRACTS.usage.models),
  )
  const bridgeNames = sortedNames.filter((name) => name.startsWith('Bridge'))
  const workspaceNames = sortedNames.filter((name) =>
    name.startsWith('Workspace'),
  )
  const projectNames = sortedNames.filter((name) => projectModelSet.has(name))
  const usageNames = sortedNames.filter((name) => usageModelSet.has(name))
  const herdrNames = sortedNames.filter(
    (name) =>
      !name.startsWith('Bridge') &&
      !name.startsWith('Workspace') &&
      !projectModelSet.has(name) &&
      !usageModelSet.has(name),
  )

  const header = [
    '// DO NOT EDIT — generated by `bun scripts/generate-host-protocol.ts` from Zod v4 host protocol contracts.',
    '// Run `bun run protocol:generate` to regenerate.',
    '',
    'import Foundation',
    '',
  ].join('\n')

  const renderFile = (
    names: string[],
    extraBlocks: string[],
    declareNamespace: boolean,
    topLevelBlocks: string[] = [],
  ): string => {
    const body = [
      ...names.map((name) =>
        indentBlock(renderDefinition(name, defs[name]!, declareNamespace)),
      ),
      ...extraBlocks.map((block) => indentBlock(block)),
    ].join('\n\n')
    const wrapperHeader = declareNamespace
      ? 'public enum GeneratedProtocol {\n'
      : 'public extension GeneratedProtocol {\n'
    const trailing =
      topLevelBlocks.length > 0 ? `\n\n${topLevelBlocks.join('\n\n')}` : ''
    return `${header}${wrapperHeader}${body}\n}${trailing}\n`
  }

  return [
    {
      path: resolve(GENERATED_DIR, 'BridgeProtocol.generated.swift'),
      content: renderFile(
        bridgeNames,
        [
          renderRpcMethodEnum(
            'BridgeRpcMethod',
            HOST_PROTOCOL_CONTRACTS.bridge.methods,
            true,
          ),
          renderRpcMethodEnum(
            'UiRpcMethod',
            HOST_PROTOCOL_CONTRACTS.ui.methods,
            true,
          ),
          renderRpcMethodEnum(
            'ModelsRpcMethod',
            HOST_PROTOCOL_CONTRACTS.models.methods,
            true,
          ),
          renderRpcMethodEnum(
            'ArtifactsRpcMethod',
            HOST_PROTOCOL_CONTRACTS.artifacts.methods,
            true,
          ),
          renderRpcMethodEnum(
            'OpenArtifactsRpcMethod',
            HOST_PROTOCOL_CONTRACTS.openArtifacts.methods,
            true,
          ),
          renderScopeRequestEnum(
            'BridgeScopeRequest',
            bridgeCases,
            true,
            rpcHelpers,
          ),
          renderScopeRequestEnum('UIScopeRequest', uiCases, true, rpcHelpers),
        ],
        true,
        [
          renderBridgeRpcClientHostProtocol(),
          renderClientHostExtension(
            'bridge',
            'BridgeScopeRequest',
            bridgeCases,
            combined,
            rpcHelpers,
          ),
        ],
      ),
    },
    {
      path: resolve(GENERATED_DIR, 'WorkspaceProtocol.generated.swift'),
      content: renderFile(
        workspaceNames,
        [
          renderWorkspaceStagePaths(false),
          renderRpcMethodEnum(
            'WorkspaceRpcMethod',
            HOST_PROTOCOL_CONTRACTS.workspace.methods,
            false,
          ),
          renderScopeRequestEnum(
            'WorkspaceScopeRequest',
            workspaceCases,
            false,
            rpcHelpers,
          ),
        ],
        false,
        [
          renderClientHostExtension(
            'workspace',
            'WorkspaceScopeRequest',
            workspaceCases,
            combined,
            rpcHelpers,
          ),
        ],
      ),
    },
    {
      path: resolve(GENERATED_DIR, 'HerdrProtocol.generated.swift'),
      content: renderFile(
        herdrNames,
        [
          renderRpcMethodEnum(
            'HerdrRpcMethod',
            HOST_PROTOCOL_CONTRACTS.herdr.methods,
            false,
          ),
          renderScopeRequestEnum(
            'HerdrScopeRequest',
            herdrCases,
            false,
            rpcHelpers,
          ),
        ],
        false,
        [
          renderClientHostExtension(
            'herdr',
            'HerdrScopeRequest',
            herdrCases,
            combined,
            rpcHelpers,
          ),
        ],
      ),
    },
    {
      path: resolve(GENERATED_DIR, 'ProjectsProtocol.generated.swift'),
      content: renderFile(
        projectNames,
        [
          renderRpcMethodEnum(
            'ProjectsRpcMethod',
            HOST_PROTOCOL_CONTRACTS.projects.methods,
            false,
          ),
          renderScopeRequestEnum(
            'ProjectsScopeRequest',
            projectsCases,
            false,
            rpcHelpers,
          ),
        ],
        false,
        [
          renderClientHostExtension(
            'projects',
            'ProjectsScopeRequest',
            projectsCases,
            combined,
            rpcHelpers,
          ),
        ],
      ),
    },
    {
      path: resolve(GENERATED_DIR, 'UsageProtocol.generated.swift'),
      content: renderFile(
        usageNames,
        [
          renderRpcMethodEnum(
            'UsageRpcMethod',
            HOST_PROTOCOL_CONTRACTS.usage.methods,
            false,
          ),
          renderScopeRequestEnum(
            'UsageScopeRequest',
            usageCases,
            false,
            rpcHelpers,
          ),
        ],
        false,
        [
          renderClientHostExtension(
            'usage',
            'UsageScopeRequest',
            usageCases,
            combined,
            rpcHelpers,
          ),
        ],
      ),
    },
  ]
}

if (import.meta.main) {
  const checkMode = process.argv.includes('--check')
  const files = generateSwiftFiles()

  if (checkMode) {
    const drifted: string[] = []
    for (const file of files) {
      if (!existsSync(file.path)) {
        drifted.push(`${file.path} (missing)`)
        continue
      }
      const existing = readFileSync(file.path, 'utf8')
      if (existing !== file.content) {
        drifted.push(file.path)
      }
    }
    if (drifted.length > 0) {
      console.error(
        `Host protocol Swift codegen drift detected in:\n${drifted.map((p) => `  - ${p}`).join('\n')}\nRun \`bun run protocol:generate\` to update.`,
      )
      process.exit(1)
    }
    console.log(
      `Host protocol Swift codegen is up to date (${files.length} files verified).`,
    )
  } else {
    for (const file of files) {
      mkdirSync(dirname(file.path), { recursive: true })
      writeFileSync(file.path, file.content, 'utf8')
      console.log(`Generated ${file.path}`)
    }
  }
}
