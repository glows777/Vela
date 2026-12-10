import TurndownService from 'turndown'
import z from 'zod'
import type { ToolDefinition } from '../../extension-api.ts'

const searchInputSchema = z.object({
  query: z.string().describe('Search keywords'),
  max_results: z
    .number()
    .describe('Number of results to return, default 5')
    .default(5),
})

type SearchInput = z.infer<typeof searchInputSchema>

/** Tavily: returns cleaned-up page content and an AI summary */
export function tavilySearchTool(apiKey: string): ToolDefinition {
  return {
    name: 'search',
    promptSnippet: 'Search the web for current information',
    executionMode: 'parallel',
    description:
      'Search the web for up-to-date information. Returns titles, links and content summaries of relevant pages',
    inputSchema: searchInputSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
    maxResultChars: 50 * 1024,
    execute: async ({ query, max_results = 5 }: SearchInput, context) => {
      const res = await fetch('https://api.tavily.com/search', {
        signal: AbortSignal.any([
          AbortSignal.timeout(15_000),
          ...(context?.signal ? [context.signal] : []),
        ]),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: apiKey,
          query,
          max_results,
          include_answer: true,
        }),
      })
      if (!res.ok) return `[web_search] Request failed: HTTP ${res.status}`

      const data = (await res.json()) as {
        answer?: string
        results?: {
          title: string
          url: string
          content?: string
          snippet?: string
        }[]
      }
      const lines: string[] = []
      if (data.answer) lines.push(`## AI summary\n${data.answer}\n`)
      for (const r of data.results || []) {
        lines.push(`### ${r.title}`)
        lines.push(r.url)
        lines.push(r.content || r.snippet || '')
        lines.push('')
      }
      return lines.join('\n') || 'No results found'
    },
  }
}

/** Serper: returns only Google result snippets; use web_fetch for the full text */
export function serperSearchTool(apiKey: string): ToolDefinition {
  return {
    name: 'search',
    promptSnippet: 'Search the web for current information',
    executionMode: 'parallel',
    description:
      'Search the web for up-to-date information. Returns titles, links and snippets of Google search results',
    inputSchema: searchInputSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
    maxResultChars: 50 * 1024,
    execute: async ({ query, max_results = 5 }: SearchInput, context) => {
      const res = await fetch('https://google.serper.dev/search', {
        signal: AbortSignal.any([
          AbortSignal.timeout(15_000),
          ...(context?.signal ? [context.signal] : []),
        ]),
        method: 'POST',
        headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: query, num: max_results }),
      })
      if (!res.ok) return `[web_search] Request failed: HTTP ${res.status}`

      const data = (await res.json()) as {
        knowledgeGraph?: { title: string; description?: string }
        organic?: { title: string; link: string; snippet?: string }[]
      }
      const lines: string[] = []
      if (data.knowledgeGraph) {
        const kg = data.knowledgeGraph
        lines.push(`## ${kg.title}`)
        if (kg.description) lines.push(kg.description)
        lines.push('')
      }
      for (const r of (data.organic || []).slice(0, max_results)) {
        lines.push(`### ${r.title}`)
        lines.push(r.link)
        lines.push(r.snippet || '')
        lines.push('')
      }
      return lines.join('\n') || 'No results found'
    },
  }
}

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
})
turndown.remove(['script', 'style', 'nav', 'footer', 'header', 'iframe'])

/** web_fetch reads at most this much of a response, so a huge download can't fill the process's memory */
export const MAX_FETCH_BYTES = 5 * 1024 * 1024

/** The body's text, cut at `limit` bytes */
async function readLimited(
  res: Response,
  limit: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: '', truncated: false }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return { text: text + decoder.decode(), truncated: false }
    if (size + value.byteLength > limit) {
      await reader.cancel()
      return {
        text: text + decoder.decode(value.subarray(0, limit - size)),
        truncated: true,
      }
    }
    text += decoder.decode(value, { stream: true })
    size += value.byteLength
  }
}

const fetchInputSchema = z.object({
  url: z.string().describe('Full URL'),
})

export const webFetchTool: ToolDefinition = {
  name: 'fetch',
  promptSnippet: 'Fetch a web page as Markdown',
  executionMode: 'parallel',
  description: 'Fetch the web page at a URL and convert it to Markdown',
  inputSchema: fetchInputSchema,
  annotations: { readOnlyHint: true, openWorldHint: true },
  maxResultChars: 50 * 1024,
  execute: async ({ url }: { url: string }, context) => {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Vela/1.0)' },
        signal: AbortSignal.any([
          AbortSignal.timeout(15000),
          ...(context?.signal ? [context.signal] : []),
        ]),
      })
      if (!res.ok) return `Fetch failed: HTTP ${res.status}`
      const { text, truncated } = await readLimited(res, MAX_FETCH_BYTES)
      const contentType =
        res.headers
          .get('content-type')
          ?.split(';', 1)[0]
          ?.trim()
          .toLowerCase() ?? ''
      const isHtml =
        contentType === 'text/html' || contentType === 'application/xhtml+xml'
      const body = isHtml ? turndown.turndown(text) : text
      return truncated
        ? `${body}\n\n[Truncated: the page is larger than ${MAX_FETCH_BYTES / 1024 / 1024} MB; only the start was read]`
        : body
    } catch (err) {
      return `Fetch failed: ${err instanceof Error ? err.message : String(err)}`
    }
  },
}
