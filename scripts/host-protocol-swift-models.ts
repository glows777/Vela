/**
 * Swift type, struct, string-enum, discriminated-union, and RPC-method-enum
 * renderers driven by self-describing Zod v4 JSON Schema metadata.
 */

import type { isBridgeExposed } from '../apps/desktop/src/shared/protocol/methods.ts'
import type { JsonSchema, SwiftFieldLike } from './host-protocol-rpc-codegen.ts'
import {
  ENUM_CASE_OVERRIDES,
  STRUCT_INIT_DEFAULTS,
  SWIFT_KEYWORDS,
} from './host-protocol-swift-config.ts'

export function escapeSwiftIdent(name: string): string {
  return SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name
}

export function toCamelCase(raw: string): string {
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

function enumCaseName(
  typeName: string,
  rawValue: string,
  schemaCases?: Readonly<Record<string, string>>,
): string {
  const schemaOverride = schemaCases?.[rawValue]
  if (schemaOverride) return schemaOverride
  const legacyOverride = ENUM_CASE_OVERRIDES[typeName]?.[rawValue]
  if (legacyOverride) return legacyOverride
  return toCamelCase(rawValue)
}

function unwrapNullable(schema: JsonSchema): {
  inner: JsonSchema
  nullable: boolean
} {
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((t) => t !== 'null')
    if (nonNull.length === 1 && schema.type.includes('null')) {
      return { inner: { ...schema, type: nonNull[0] }, nullable: true }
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

export function resolveSwiftType(
  schema: JsonSchema,
  jsonFieldName?: string,
): { swiftType: string; isNullable: boolean } {
  const { inner, nullable } = unwrapNullable(schema)
  const explicit = schema['x-swift-type'] ?? inner['x-swift-type']
  if (explicit) {
    const swiftType =
      nullable && !explicit.endsWith('?') ? `${explicit}?` : explicit
    return { swiftType, isNullable: nullable }
  }
  if (inner.$ref) {
    const prefix = '#/$defs/'
    const name = inner.$ref.startsWith(prefix)
      ? inner.$ref.slice(prefix.length)
      : inner.$ref
    return { swiftType: nullable ? `${name}?` : name, isNullable: nullable }
  }
  if (isEmptyAnySchema(inner)) {
    return {
      swiftType: nullable ? 'AnyJSON?' : 'AnyJSON',
      isNullable: nullable,
    }
  }
  if (inner.type === 'string') {
    return { swiftType: nullable ? 'String?' : 'String', isNullable: nullable }
  }
  if (inner.type === 'boolean') {
    return { swiftType: nullable ? 'Bool?' : 'Bool', isNullable: nullable }
  }
  if (inner.type === 'integer') {
    const base = inner.format === 'int64' ? 'Int64' : 'Int'
    return { swiftType: nullable ? `${base}?` : base, isNullable: nullable }
  }
  if (inner.type === 'number') {
    return { swiftType: nullable ? 'Double?' : 'Double', isNullable: nullable }
  }
  if (inner.type === 'array' && inner.items) {
    const item = resolveSwiftType(inner.items)
    const base = `[${item.swiftType}]`
    return { swiftType: nullable ? `${base}?` : base, isNullable: nullable }
  }
  if (
    inner.type === 'object' &&
    inner.additionalProperties &&
    typeof inner.additionalProperties === 'object'
  ) {
    const val = resolveSwiftType(inner.additionalProperties)
    const base = `[String: ${val.swiftType}]`
    return { swiftType: nullable ? `${base}?` : base, isNullable: nullable }
  }
  throw new Error(
    `Unsupported JSON Schema node for ${jsonFieldName ?? '<anonymous>'}: ${JSON.stringify(schema)}`,
  )
}

export function buildFields(
  typeName: string,
  schema: JsonSchema,
): SwiftFieldLike[] {
  const properties = schema.properties ?? {}
  const required = new Set(schema.required ?? [])
  const defaultOverrides = STRUCT_INIT_DEFAULTS[typeName] ?? {}
  const fields: SwiftFieldLike[] = []
  for (const [jsonName, propSchema] of Object.entries(properties)) {
    const swiftOptionalMeta = propSchema['x-swift-optional']
    const isRequired =
      swiftOptionalMeta !== undefined
        ? !swiftOptionalMeta
        : required.has(jsonName)
    let swiftType: string
    let isNullable = false
    let isOptional: boolean
    if (propSchema['x-swift-type']) {
      swiftType = propSchema['x-swift-type']
      isOptional =
        swiftOptionalMeta !== undefined
          ? swiftOptionalMeta
          : !isRequired || swiftType.endsWith('?')
      if (isOptional && !swiftType.endsWith('?')) {
        swiftType = `${swiftType}?`
      }
    } else {
      const resolved = resolveSwiftType(propSchema, jsonName)
      isNullable = resolved.isNullable
      isOptional =
        swiftOptionalMeta !== undefined
          ? swiftOptionalMeta
          : !isRequired || resolved.isNullable
      swiftType =
        isOptional && !resolved.swiftType.endsWith('?')
          ? `${resolved.swiftType}?`
          : resolved.swiftType
    }
    const swiftName = toCamelCase(jsonName)
    const defaultExpr =
      defaultOverrides[jsonName] ??
      propSchema['x-swift-default'] ??
      (isOptional ? 'nil' : undefined)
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
  schemaCases?: Readonly<Record<string, string>>,
): string {
  const access = emitPublic ? 'public ' : ''
  const lines: string[] = [
    `${access}enum ${typeName}: String, Codable, Sendable, Equatable {`,
  ]
  for (const raw of values) {
    const caseName = escapeSwiftIdent(enumCaseName(typeName, raw, schemaCases))
    lines.push(
      caseName === raw
        ? `    case ${caseName}`
        : `    case ${caseName} = "${raw}"`,
    )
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
  if (fields.length > 0) {
    lines.push('', '    public init(')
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
    lines.push('', '    enum CodingKeys: String, CodingKey {')
    for (const f of fields) {
      const ident = escapeSwiftIdent(f.swiftName)
      lines.push(
        f.swiftName === f.jsonName
          ? `        case ${ident}`
          : `        case ${ident} = "${f.jsonName}"`,
      )
    }
    lines.push('    }')
  }
  if (hasRequiredNullable) {
    lines.push(
      '',
      '    public func encode(to encoder: Encoder) throws {',
      '        var container = encoder.container(keyedBy: CodingKeys.self)',
    )
    for (const f of fields) {
      const ident = escapeSwiftIdent(f.swiftName)
      lines.push(
        !f.isRequired
          ? `        try container.encodeIfPresent(${ident}, forKey: .${f.swiftName})`
          : `        try container.encode(${ident}, forKey: .${f.swiftName})`,
      )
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

function renderDecodeAssignment(
  variant: { caseName: string; payloadFields: SwiftFieldLike[] },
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

function renderDiscriminatedUnion(
  typeName: string,
  schema: JsonSchema,
  variants: JsonSchema[],
  emitPublic: boolean,
): string {
  const disc = findDiscriminator(variants)
  const unlabeled = schema['x-swift-unlabeled'] === true
  const schemaCases = schema['x-swift-cases']

  const allKeySet = new Map<string, string>()
  allKeySet.set(toCamelCase(disc.key), disc.key)
  const parsedVariants = variants.map((variant) => {
    const rawConst = variant.properties![disc.key]!.const as string | boolean
    const caseName = enumCaseName(typeName, String(rawConst), schemaCases)
    const payloadFields = buildFields(typeName, variant).filter(
      (f) => f.jsonName !== disc.key,
    )
    for (const f of payloadFields) allKeySet.set(f.swiftName, f.jsonName)
    return { rawConst, caseName, payloadFields }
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

  lines.push('', '    enum CodingKeys: String, CodingKey {')
  for (const [swiftName, jsonName] of allKeySet.entries()) {
    const ident = escapeSwiftIdent(swiftName)
    lines.push(
      swiftName === jsonName
        ? `        case ${ident}`
        : `        case ${ident} = "${jsonName}"`,
    )
  }
  lines.push('    }')

  const discIdent = escapeSwiftIdent(toCamelCase(disc.key))
  lines.push(
    '',
    '    public init(from decoder: Decoder) throws {',
    '        let container = try decoder.container(keyedBy: CodingKeys.self)',
  )
  if (disc.kind === 'boolean') {
    lines.push(
      `        let ${discIdent} = try container.decode(Bool.self, forKey: .${discIdent})`,
    )
    const trueVar = parsedVariants.find((v) => v.rawConst === true)!
    const falseVar = parsedVariants.find((v) => v.rawConst === false)!
    lines.push(
      `        if ${discIdent} {`,
      renderDecodeAssignment(trueVar, unlabeled, '            '),
      '        } else {',
      renderDecodeAssignment(falseVar, unlabeled, '            '),
      '        }',
    )
  } else {
    lines.push(
      `        let ${discIdent} = try container.decode(String.self, forKey: .${discIdent})`,
      `        switch ${discIdent} {`,
    )
    for (const v of parsedVariants) {
      lines.push(
        `        case "${String(v.rawConst)}":`,
        renderDecodeAssignment(v, unlabeled, '            '),
      )
    }
    lines.push(
      '        default:',
      '            throw DecodingError.dataCorruptedError(',
      `                forKey: .${discIdent},`,
      '                in: container,',
      `                debugDescription: "Unknown ${typeName} ${disc.key} '\\(${discIdent})'"`,
      '            )',
      '        }',
    )
  }
  lines.push(
    '    }',
    '',
    '    public func encode(to encoder: Encoder) throws {',
    '        var container = encoder.container(keyedBy: CodingKeys.self)',
    '        switch self {',
  )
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
    lines.push(
      disc.kind === 'boolean'
        ? `            try container.encode(${String(v.rawConst)}, forKey: .${discIdent})`
        : `            try container.encode("${String(v.rawConst)}", forKey: .${discIdent})`,
    )
    for (const f of v.payloadFields) {
      const ident = escapeSwiftIdent(f.swiftName)
      lines.push(
        !f.isRequired
          ? `            try container.encodeIfPresent(${ident}, forKey: .${f.swiftName})`
          : `            try container.encode(${ident}, forKey: .${f.swiftName})`,
      )
    }
  }
  lines.push('        }', '    }', '}')
  return lines.join('\n')
}

export function renderDefinition(
  name: string,
  schema: JsonSchema,
  emitPublic: boolean,
): string {
  if (schema.type === 'string' && Array.isArray(schema.enum)) {
    return renderStringEnum(
      name,
      schema.enum.map((v) => String(v)),
      emitPublic,
      schema['x-swift-cases'],
    )
  }
  if (schema.type === 'object' && schema.properties) {
    return renderStruct(name, schema, emitPublic)
  }
  if (Array.isArray(schema.oneOf)) {
    return renderDiscriminatedUnion(name, schema, schema.oneOf, emitPublic)
  }
  throw new Error(
    `Unsupported top-level $def schema for ${name}: ${JSON.stringify(schema)}`,
  )
}

export function renderRpcMethodEnum(
  typeName: string,
  methods: Record<
    string,
    { readonly exposure: Parameters<typeof isBridgeExposed>[0] }
  >,
  emitPublic: boolean,
  isExposed: typeof isBridgeExposed,
): string {
  const exposed = Object.entries(methods)
    .filter(([, spec]) => isExposed(spec.exposure))
    .map(([name]) => name)
  const access = emitPublic ? 'public ' : ''
  const lines: string[] = [
    `${access}enum ${typeName}: String, Codable, Sendable, Equatable, CaseIterable {`,
  ]
  for (const raw of exposed) {
    const caseName = escapeSwiftIdent(toCamelCase(raw))
    lines.push(
      caseName === raw
        ? `    case ${caseName}`
        : `    case ${caseName} = "${raw}"`,
    )
  }
  lines.push('}')
  return lines.join('\n')
}
