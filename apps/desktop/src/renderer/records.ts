/**
 * Copy-on-write deletion of one key. Returns the same record when the key is absent, so callers
 * can pass the result straight into a snapshot patch without invalidating unchanged slices.
 */
export const withoutKey = <Value>(
  record: Record<string, Value>,
  key?: string,
): Record<string, Value> => {
  if (key === undefined || record[key] === undefined) return record
  const next = { ...record }
  delete next[key]
  return next
}
