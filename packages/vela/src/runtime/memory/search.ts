import { bm25Rank } from '../../shared/memory-primitives.ts'

export interface SearchHit<T> {
  entry: T
  score: number
}

/**
 * BM25 ranking, much more accurate than a plain `includes` keyword match:
 * - tf saturation: a term appearing 10 times scores close to one appearing 100 times
 * - idf: common terms weigh less, rare terms weigh more
 * - length normalization: long documents do not rank first just for having more text
 */
export function bm25Search<
  T extends { name: string; description: string; content: string },
>(entries: T[], query: string, topK = 5): SearchHit<T>[] {
  return bm25Rank(entries, query, { topK })
}
