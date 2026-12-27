export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.zip': 'application/zip',
  '.log': 'text/plain',
}

/** Resolve before choosing whether to capture bytes. Never normalize the OS path. */
export function attachmentMimeType(
  name: string,
  supplied?: string,
): string | undefined {
  const type = supplied?.trim()
  if (type) return type
  const filename = name.trim()
  const dot = filename.lastIndexOf('.')
  if (dot > 0) return MIME_BY_EXTENSION[filename.slice(dot).toLowerCase()]
}

export function isImageMimeType(mimeType?: string): boolean {
  return Boolean(mimeType?.toLowerCase().startsWith('image/'))
}
