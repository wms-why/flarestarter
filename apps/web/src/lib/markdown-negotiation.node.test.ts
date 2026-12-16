import { describe, expect, test } from 'vitest'
import {
  MARKDOWN_CONTENT_TYPE,
  MARKDOWN_TOKENS_HEADER,
  appendVaryAccept,
  estimateMarkdownTokens,
  markdownResponseHeaders,
  prefersMarkdown,
} from './markdown-negotiation'

describe('prefersMarkdown', () => {
  test('defaults to HTML when the header is missing/empty or browser-like', () => {
    expect(prefersMarkdown(null)).toBe(false)
    expect(prefersMarkdown(undefined)).toBe(false)
    expect(prefersMarkdown('')).toBe(false)
    expect(prefersMarkdown('*/*')).toBe(false)
    expect(
      prefersMarkdown(
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      ),
    ).toBe(false)
  })

  test('negotiates Markdown for explicit text/markdown requests', () => {
    expect(prefersMarkdown('text/markdown')).toBe(true)
    expect(prefersMarkdown('text/markdown; charset=utf-8')).toBe(true)
    expect(prefersMarkdown('Text/Markdown')).toBe(true)
    expect(prefersMarkdown('text/x-markdown')).toBe(true)
    expect(prefersMarkdown('text/markdown, text/html;q=0.9')).toBe(true)
    expect(prefersMarkdown('text/markdown, */*;q=0.8')).toBe(true)
    expect(prefersMarkdown('text/markdown, text/html')).toBe(true)
  })

  test('respects q-values when the client prefers HTML', () => {
    expect(prefersMarkdown('text/markdown;q=0.5, text/html;q=0.9')).toBe(false)
    expect(prefersMarkdown('text/html, text/markdown;q=0.5')).toBe(false)
    expect(prefersMarkdown('text/markdown;q=0, text/html')).toBe(false)
    expect(prefersMarkdown('text/*;q=0.9, text/markdown;q=0.8')).toBe(false)
  })

  test('ignores malformed q-values', () => {
    expect(prefersMarkdown('text/markdown;q=not-a-number')).toBe(false)
  })
})

describe('appendVaryAccept', () => {
  test('sets Vary when absent and appends without dropping dimensions', () => {
    const headers = new Headers()
    appendVaryAccept(headers)
    expect(headers.get('vary')).toBe('Accept')

    const withEncoding = new Headers({ vary: 'Accept-Encoding' })
    appendVaryAccept(withEncoding)
    expect(withEncoding.get('vary')).toBe('Accept-Encoding, Accept')
  })

  test('is idempotent (case-insensitive) and leaves wildcard Vary alone', () => {
    const already = new Headers({ vary: 'accept, Origin' })
    appendVaryAccept(already)
    expect(already.get('vary')).toBe('accept, Origin')

    const wildcard = new Headers({ vary: '*' })
    appendVaryAccept(wildcard)
    expect(wildcard.get('vary')).toBe('*')
  })
})

describe('estimateMarkdownTokens', () => {
  test('returns 0 for empty input and a positive estimate otherwise', () => {
    expect(estimateMarkdownTokens('')).toBe(0)
    expect(estimateMarkdownTokens('   ')).toBe(0)
    expect(estimateMarkdownTokens('abcd')).toBe(1)
    expect(estimateMarkdownTokens('abcdefgh')).toBe(2)
  })
})

describe('markdownResponseHeaders', () => {
  test('swaps content type and drops HTML-only body headers', () => {
    const source = new Headers({
      'content-type': 'text/html; charset=utf-8',
      'content-length': '1234',
      'content-encoding': 'gzip',
      'content-range': 'bytes 0-1/2',
      'transfer-encoding': 'chunked',
      etag: '"abc"',
      'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
      vary: 'Accept-Encoding',
      'x-custom': 'kept',
      'strict-transport-security': 'max-age=1',
    })

    const headers = markdownResponseHeaders(source, '# Hello\n\nBody text here.')
    expect(headers.get('content-type')).toBe(MARKDOWN_CONTENT_TYPE)
    expect(headers.get('vary')).toBe('Accept-Encoding, Accept')
    expect(headers.get(MARKDOWN_TOKENS_HEADER)).toBe(
      String(estimateMarkdownTokens('# Hello\n\nBody text here.')),
    )
    expect(headers.get('x-custom')).toBe('kept')
    expect(headers.get('strict-transport-security')).toBe('max-age=1')
    for (const dropped of [
      'content-length',
      'content-encoding',
      'content-range',
      'transfer-encoding',
      'etag',
      'last-modified',
    ]) {
      expect(headers.has(dropped)).toBe(false)
    }
  })
})
