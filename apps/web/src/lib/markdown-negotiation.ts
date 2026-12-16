/**
 * HTTP content negotiation for `Accept: text/markdown`.
 *
 * Agents ask for a clean Markdown representation by sending `text/markdown` in
 * the `Accept` header (see https://llmstxt.org and Cloudflare's Markdown for
 * Agents). Browsers never advertise it, so HTML stays the default.
 *
 * This module is deliberately pure (no Worker imports) so the parsing and
 * header rules stay unit-testable in the node pool.
 */

export const MARKDOWN_CONTENT_TYPE = 'text/markdown; charset=utf-8'
export const MARKDOWN_TOKENS_HEADER = 'x-markdown-tokens'

/** Headers describing the original HTML body; they are wrong for Markdown. */
const HTML_BODY_HEADERS = [
  'content-length',
  'content-encoding',
  'content-range',
  'transfer-encoding',
  'etag',
  'last-modified',
]

interface AcceptEntry {
  type: string
  q: number
}

function parseAccept(header: string): AcceptEntry[] {
  return header.split(',').flatMap((part) => {
    const [rawType, ...params] = part.trim().split(';')
    const type = rawType?.trim().toLowerCase()
    if (!type) return []
    let q = 1
    for (const param of params) {
      const [rawKey, rawValue] = param.split('=')
      if (rawKey?.trim().toLowerCase() !== 'q') continue
      const parsed = Number.parseFloat((rawValue ?? '').trim())
      q = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0
    }
    return [{ type, q }]
  })
}

/**
 * Quality for a concrete type using RFC 9110 precedence:
 * exact `type/subtype` → `type/*` → wildcard. The most specific listed range wins,
 * so an explicit `text/html;q=0.5` overrides a broader wildcard `q=1`.
 */
function qualityFor(entries: AcceptEntry[], target: string, typeRange: string): number {
  for (const candidate of [target, typeRange, '*/*']) {
    const matches = entries.filter((entry) => entry.type === candidate)
    if (matches.length > 0) return Math.max(...matches.map((entry) => entry.q))
  }
  return 0
}

/**
 * True when the client explicitly prefers a Markdown representation over HTML.
 * A missing/empty header, `Accept: * / *`, or browsers' normal HTML Accept
 * header all return false.
 */
export function prefersMarkdown(acceptHeader: string | null | undefined): boolean {
  if (!acceptHeader) return false
  const entries = parseAccept(acceptHeader)
  const markdown = entries.filter(
    (entry) => entry.type === 'text/markdown' || entry.type === 'text/x-markdown',
  )
  if (markdown.length === 0) return false
  const markdownQ = Math.max(...markdown.map((entry) => entry.q))
  if (markdownQ <= 0) return false
  const htmlQ = qualityFor(entries, 'text/html', 'text/*')
  // Equal qualities: honour the explicit markdown request (some agents send
  // `text/markdown, text/html;q=0.9`, others send both at q=1).
  return markdownQ >= htmlQ
}

/**
 * Append `Accept` to a response's `Vary` header without dropping dimensions
 * already declared by the handler (e.g. `Accept-Encoding`). `Vary: *` already
 * covers everything and is left untouched.
 */
export function appendVaryAccept(headers: Headers): void {
  const current = headers.get('vary')
  if (!current) {
    headers.set('vary', 'Accept')
    return
  }
  const values = current.split(',').map((value) => value.trim().toLowerCase())
  if (values.includes('*') || values.includes('accept')) return
  headers.set('vary', `${current}, Accept`)
}

/**
 * Rough token count for the `x-markdown-tokens` response header. Exact
 * tokenizers are model-specific and heavy; the conventional ~4 chars/token
 * estimate is what agents use for budgeting.
 */
export function estimateMarkdownTokens(markdown: string): number {
  const text = markdown.trim()
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

/**
 * Build response headers for a Markdown variant from the source HTML response.
 * Keeps security/caching headers, swaps Content-Type, adds `Vary: Accept`, and
 * drops headers that only described the HTML body.
 */
export function markdownResponseHeaders(source: Headers, markdown: string): Headers {
  const headers = new Headers(source)
  for (const name of HTML_BODY_HEADERS) headers.delete(name)
  headers.set('content-type', MARKDOWN_CONTENT_TYPE)
  appendVaryAccept(headers)
  headers.set(MARKDOWN_TOKENS_HEADER, String(estimateMarkdownTokens(markdown)))
  return headers
}
