/**
 * HTML → Markdown conversion for content negotiation.
 *
 * Runs inside the Worker (no browser DOM), so HTML is parsed with domino and
 * serialized by turndown (+ GFM tables/strikethrough/task lists). Before
 * conversion we pick the primary content container (`<article>` → `<main>` →
 * `<body>`) and strip page chrome — navigation, headers/footers, scripts,
 * styles, buttons and decorative SVGs — so agents get the content, not the
 * layout.
 */
import * as domino from '@mixmark-io/domino'
import TurndownService from 'turndown'
import { gfm } from 'turndown-plugin-gfm'

/** Elements that are page chrome or non-content, never part of the document. */
const NON_CONTENT_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'nav',
  'header',
  'footer',
  'aside',
  'form',
  'button',
  '[aria-hidden="true"]',
  '[hidden]',
].join(',')

function yamlScalar(value: string): string {
  // JSON string literals are valid YAML double-quoted scalars — this escapes
  // quotes/newlines/backslashes without a YAML dependency.
  return JSON.stringify(value.trim())
}

/** YAML frontmatter from the page's title/description/og:image meta tags. */
function extractFrontmatter(doc: Document): string {
  const meta = (selector: string) =>
    doc.querySelector(selector)?.getAttribute('content')?.trim() ?? ''
  const title =
    meta('meta[name="title"]') ||
    meta('meta[property="og:title"]') ||
    doc.querySelector('title')?.textContent?.trim() ||
    ''
  const description =
    meta('meta[name="description"]') || meta('meta[property="og:description"]')
  const image = meta('meta[property="og:image"]')

  const lines: string[] = []
  if (title) lines.push(`title: ${yamlScalar(title)}`)
  if (description) lines.push(`description: ${yamlScalar(description)}`)
  if (image) lines.push(`image: ${yamlScalar(image)}`)
  if (lines.length === 0) return ''
  return ['---', ...lines, '---'].join('\n')
}

function createTurndown(): TurndownService {
  const service = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    fence: '```',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  })
  service.use(gfm)
  return service
}

/** Convert an HTML document to Markdown with YAML frontmatter when available. */
export function htmlToMarkdown(html: string): string {
  const doc = domino.createDocument(html)
  const frontmatter = extractFrontmatter(doc)

  const root =
    doc.querySelector('article') ??
    doc.querySelector('main') ??
    doc.body
  if (!root) return ''

  for (const element of Array.from(root.querySelectorAll(NON_CONTENT_SELECTOR))) {
    element.remove()
  }

  const body = createTurndown()
    .turndown(root as unknown as HTMLElement)
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const document = frontmatter ? `${frontmatter}\n\n${body}` : body
  return document ? `${document}\n` : ''
}
