import { describe, expect, test } from 'vitest'
import { htmlToMarkdown } from './html-to-markdown'

const PAGE = `<!doctype html>
<html>
  <head>
    <title>Fallback title</title>
    <meta name="description" content="A short summary." />
    <meta property="og:image" content="https://example.com/cover.png" />
    <style>.x { color: red }</style>
  </head>
  <body>
    <header><nav><a href="/">Home</a><button>Menu</button></nav></header>
    <main>
      <h1>Hello title</h1>
      <p>Intro with <strong>bold</strong> and <a href="/docs">a link</a>.</p>
      <h2><a href="#section">Section</a><button aria-label="Copy Anchor">c</button></h2>
      <ul><li>One</li><li>Two</li></ul>
      <pre><code class="language-ts">const x = 1</code></pre>
      <table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
      <svg><text>icon</text></svg>
      <button>Copy Markdown</button>
      <form><input value="secret" /></form>
    </main>
    <footer>Copyright footer</footer>
    <script>window.__secret = 1</script>
  </body>
</html>`

describe('htmlToMarkdown', () => {
  test('extracts frontmatter, converts content, and strips page chrome', () => {
    const markdown = htmlToMarkdown(PAGE)

    expect(markdown).toMatch(/^---\ntitle: "Fallback title"\n/)
    expect(markdown).toContain('description: "A short summary."')
    expect(markdown).toContain('image: "https://example.com/cover.png"')
    expect(markdown).toContain('# Hello title')
    expect(markdown).toContain('**bold**')
    expect(markdown).toContain('[a link](/docs)')
    expect(markdown).toContain('## [Section](#section)')
    expect(markdown).toContain('-   One')
    expect(markdown).toContain('```ts')
    expect(markdown).toContain('const x = 1')
    expect(markdown).toContain('| A | B |')
    expect(markdown).toContain('| 1 | 2 |')

    expect(markdown).not.toContain('Home')
    expect(markdown).not.toContain('Menu')
    expect(markdown).not.toContain('Copy Markdown')
    expect(markdown).not.toContain('Copyright footer')
    expect(markdown).not.toContain('window.__secret')
    expect(markdown).not.toContain('color: red')
    expect(markdown).not.toContain('<svg')
    expect(markdown).not.toContain('input')
  })

  test('prefers <article> when present', () => {
    const markdown = htmlToMarkdown(
      '<html><body><article><h1>Article</h1><p>Body</p></article><aside>Sidebar</aside></body></html>',
    )
    expect(markdown).toContain('# Article')
    expect(markdown).toContain('Body')
    expect(markdown).not.toContain('Sidebar')
  })

  test('falls back to <body> and omits frontmatter when no metadata exists', () => {
    const markdown = htmlToMarkdown('<html><body><p>Just a paragraph.</p></body></html>')
    expect(markdown).toBe('Just a paragraph.\n')
  })

  test('returns an empty string for blank input', () => {
    expect(htmlToMarkdown('')).toBe('')
  })
})
