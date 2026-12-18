/** Extracts `<hc from="...">` XML and legacy markdown-quote sub-agent reports from user messages. */

const HC_XML_RE = /<hc\b([^>]*)>([\s\S]*?)<\/hc>/g
const HC_ATTR_RE = /\b(from|reach)=(?:"([^"]*)"|'([^']*)')/g
const HC_QUOTE_RE = /^>\s+\*\*From `([^`]+)`\*\*(?:\s+\(([^)]+)\))?/m

type HcReport = {
  from: string
  reach?: string
  body: string
}

export function extractHcReports(text: string): HcReport[] {
  const reports: HcReport[] = []
  if (text.includes('<hc')) {
    HC_XML_RE.lastIndex = 0
    for (let m = HC_XML_RE.exec(text); m; m = HC_XML_RE.exec(text)) {
      let from = ''
      let reach = ''
      HC_ATTR_RE.lastIndex = 0
      for (
        let a = HC_ATTR_RE.exec(m[1] ?? '');
        a;
        a = HC_ATTR_RE.exec(m[1] ?? '')
      ) {
        const val = (a[2] ?? a[3] ?? '').trim()
        if (a[1] === 'from') from = val
        if (a[1] === 'reach') reach = val
      }
      if (from) {
        reports.push({
          from,
          ...(reach ? { reach } : {}),
          body: (m[2] ?? '').trim(),
        })
      }
    }
    if (reports.length > 0) return reports
  }

  const quoteMatch = HC_QUOTE_RE.exec(text)
  if (!quoteMatch?.[1]) return reports
  const lines = text.slice(quoteMatch.index).split('\n')
  const bodyLines: string[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.startsWith('>')) break
    bodyLines.push(line.replace(/^>\s?/, ''))
  }
  reports.push({
    from: quoteMatch[1],
    ...(quoteMatch[2] ? { reach: quoteMatch[2] } : {}),
    body: bodyLines.join('\n').trim(),
  })
  return reports
}
