export interface MigrationDatabase {
  readonly path: string
  readonly schemaVersion: number
  exec(sql: string): void
  run(
    sql: string,
    ...params: (string | number | bigint | Uint8Array | null)[]
  ): unknown
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: (string | number | bigint | Uint8Array | null)[]
  ): T | undefined
  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: (string | number | bigint | Uint8Array | null)[]
  ): T[]
  transaction<T>(fn: () => T, mode?: 'IMMEDIATE' | 'DEFERRED'): T
}
