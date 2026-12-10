/**
 * `db:*` scripts decide which D1 database to migrate by reading the *real*
 * wrangler config. A wrong answer here runs migrations against the wrong
 * database, so this gate pins the four ways it could get it wrong:
 *
 *   1. a commented-out `database_name` (the "we used to call it this" note),
 *   2. the named environment block (`--env production`),
 *   3. the `config.dbName` fallback in package.json,
 *   4. the built-in default when there is nothing to read.
 */
import { test, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_DB_NAME, resolveDbName, stripJsonComments } from '../../scripts/db-name.mjs'

/** A throwaway directory with the given files, cleaned up by the OS. */
function fixture(files: Record<string, string>): { dir: string; paths: { wranglerPath: string; packagePath: string } } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-name-'))
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content)
  }
  return {
    dir,
    paths: { wranglerPath: path.join(dir, 'wrangler.jsonc'), packagePath: path.join(dir, 'package.json') },
  }
}

const WRANGLER = `{
  // 本地库是 flarestarter-db —— but see the note below.
  "name": "flarestarter",
  "d1_databases": [
    {
      // "database_name": "commented-out-db",   ← must NOT be read
      "binding": "DB",
      /* "database_name": "block-commented-db", */
      "database_name": "local-db",
      "database_id": "00000000-0000-0000-0000-000000000000"
    }
  ],
  "env": {
    "production": {
      "name": "flarestarter-production",
      "d1_databases": [
        { "binding": "DB", "database_name": "prod-db", "database_id": "11111111-1111-1111-1111-111111111111" }
      ]
    },
    "staging": {
      "name": "flarestarter-staging",
      "d1_databases": [
        { "binding": "DB", "database_name": "staging-db", "database_id": "22222222-2222-2222-2222-222222222222" }
      ]
    }
  }
}
`

test('reads the top-level database_name, ignoring commented-out ones', () => {
  const { paths } = fixture({ 'wrangler.jsonc': WRANGLER })
  expect(resolveDbName(paths)).toBe('local-db')
})

test('--env reads that environment block, not the first one it sees', () => {
  const { paths } = fixture({ 'wrangler.jsonc': WRANGLER })
  expect(resolveDbName({ ...paths, env: 'production' })).toBe('prod-db')
  // Registration order must not matter (the bug the brace scan fixed).
  expect(resolveDbName({ ...paths, env: 'staging' })).toBe('staging-db')
})

test('a named env that is not configured falls back, it does not throw', () => {
  const { paths } = fixture({
    'wrangler.jsonc': WRANGLER,
    'package.json': JSON.stringify({ config: { dbName: 'fallback-db' } }),
  })
  expect(resolveDbName({ ...paths, env: 'nope' })).toBe('fallback-db')
})

test('falls back to package.json config.dbName', () => {
  const { paths } = fixture({ 'package.json': JSON.stringify({ config: { dbName: 'pkg-db' } }) })
  expect(resolveDbName(paths)).toBe('pkg-db')
})

test('falls back to the default when nothing is readable', () => {
  const { paths } = fixture({})
  expect(resolveDbName(paths)).toBe(DEFAULT_DB_NAME)
  expect(DEFAULT_DB_NAME).toBe('flarestarter-db')
})

test('a broken package.json still falls back to the default', () => {
  const { paths } = fixture({ 'package.json': '{ not json' })
  expect(resolveDbName(paths)).toBe(DEFAULT_DB_NAME)
})

test('stripJsonComments removes comments but keeps strings intact', () => {
  const input = `{
    "url": "https://example.com/a//b", // trailing comment
    /* block
       comment */
    "keep": "value"
  }`
  const stripped = stripJsonComments(input)
  // `//` inside a string survives; comments do not.
  expect(stripped).toContain('"https://example.com/a//b"')
  expect(stripped).toContain('"keep": "value"')
  expect(stripped).not.toContain('trailing comment')
  expect(stripped).not.toContain('block')
  // Newlines are preserved so error line numbers still line up.
  expect(stripped.split('\n').length).toBe(input.split('\n').length)
})

test('stripJsonComments does not let an escaped quote end a string', () => {
  const stripped = stripJsonComments('{ "a": "he said \\"// not a comment\\"" }')
  expect(stripped).toContain('"he said \\"// not a comment\\""')
})
