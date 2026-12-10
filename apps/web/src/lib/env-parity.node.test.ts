/**
 * Template parity gate: one key list, three files that must agree.
 *
 * `env-validate.ts` is the schema the Worker boots against. `.dev.vars.example`
 * is what a new clone copies for `pnpm dev`, and `wrangler.example.jsonc` is what
 * it copies for `pnpm cf-typegen` / `wrangler deploy`. When they drift the
 * failure is always the same shape and always late: a key that works locally but
 * is missing from `Cloudflare.Env` (so `env.NEW_KEY` does not typecheck), or a
 * var declared in wrangler but never read (a ghost that looks configured).
 *
 * So: same key set, both directions, no exceptions.
 */
import { test, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { ENV_KEYS } from './env-validate'
// The JSONC comment stripper the `db:*` scripts already need (`// "key": "old"`
// inside a comment must not read as configuration).
import { stripJsonComments } from '../../scripts/db-name.mjs'

const ROOT = process.cwd()

function read(file: string): string {
  return fs.readFileSync(path.join(ROOT, file), 'utf8')
}

/** Keys declared inside the `vars` block of a wrangler config. */
function wranglerVarKeys(text: string): string[] {
  const stripped = stripJsonComments(text)
  const start = stripped.search(/"vars"\s*:\s*\{/)
  if (start === -1) return []

  // Brace-depth scan: `vars` holds only flat strings today, but a brace scan
  // cannot be fooled by a nested object or by `{` inside a value.
  const open = stripped.indexOf('{', start)
  let depth = 0
  let end = -1
  for (let i = open; i < stripped.length; i++) {
    if (stripped[i] === '{') depth++
    else if (stripped[i] === '}') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end === -1) return []

  const block = stripped.slice(open, end + 1)
  return [...block.matchAll(/"([A-Z][A-Z0-9_]*)"\s*:/g)].map((match) => match[1])
}

/** Keys assigned in a dotenv file (comments and blanks ignored). */
function dotenvKeys(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => line.split('=')[0].trim())
    .filter((key) => key.length > 0)
}

function diff(expected: readonly string[], actual: readonly string[]) {
  const a = new Set(expected)
  const b = new Set(actual)
  return {
    missing: [...a].filter((key) => !b.has(key)),
    ghost: [...b].filter((key) => !a.has(key)),
  }
}

const SCHEMA_KEYS = [...ENV_KEYS].sort()
const DEV_VARS_KEYS = dotenvKeys(read('.dev.vars.example')).sort()
const WRANGLER_KEYS = wranglerVarKeys(read('wrangler.example.jsonc')).sort()

test('the schema exposes a sane key list', () => {
  // 39 keys today; the exact number matters less than "it is not empty and it
  // picked up the required ones". A silent 0 would make the parity tests below
  // vacuous.
  expect(SCHEMA_KEYS.length).toBeGreaterThan(20)
  expect(SCHEMA_KEYS).toEqual(expect.arrayContaining(['BETTER_AUTH_SECRET', 'BETTER_AUTH_URL']))
  // Duplicates would mean a key is declared twice in the schema.
  expect(new Set(SCHEMA_KEYS).size).toBe(SCHEMA_KEYS.length)
})

test('.dev.vars.example lists exactly the keys env-validate reads', () => {
  const { missing, ghost } = diff(SCHEMA_KEYS, DEV_VARS_KEYS)
  expect(
    missing,
    'Add these to apps/web/.dev.vars.example — a fresh clone cannot configure them otherwise.',
  ).toEqual([])
  expect(
    ghost,
    'These are in .dev.vars.example but no longer read by env-validate.ts: delete them or wire them up.',
  ).toEqual([])
})

test('wrangler.example.jsonc vars list exactly the keys env-validate reads', () => {
  const { missing, ghost } = diff(SCHEMA_KEYS, WRANGLER_KEYS)
  expect(
    missing,
    'Declare these in the `vars` block of apps/web/wrangler.example.jsonc, or `wrangler types` ' +
      'will not put them on Cloudflare.Env for a fresh clone.',
  ).toEqual([])
  expect(
    ghost,
    'These are declared in wrangler.example.jsonc but never read: dead config that looks live.',
  ).toEqual([])
})

test('no placeholder in the committed templates looks like a real secret', () => {
  // Belt and braces: the example files are committed, so a value pasted from a
  // real `.dev.vars` would leak into git. Every non-empty value must be a
  // documented local-only placeholder.
  const suspicious = read('.dev.vars.example')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => {
      const [key, ...rest] = line.split('=')
      return { key: key.trim(), value: rest.join('=').trim() }
    })
    .filter(({ key, value }) => value.length > 0 && !['BETTER_AUTH_URL'].includes(key))

  expect(suspicious).toEqual([])
})

test('the committed worker-configuration.d.ts declares every key', () => {
  // `Cloudflare.Env` is generated from `wrangler.jsonc` by `wrangler types`, and
  // the generated file is committed so a fresh clone typechecks before it owns a
  // local config. If a key is added to the example but the committed types are
  // stale, `env.NEW_KEY` silently fails to typecheck (or needs a cast) for
  // everyone else while working fine on the machine that ran cf-typegen.
  const dts = read('worker-configuration.d.ts')
  const declared = new Set(
    [...dts.matchAll(/^\s*([A-Z][A-Z0-9_]*)\??:\s/mg)].map((match) => match[1]),
  )
  const missing = SCHEMA_KEYS.filter((key) => !declared.has(key))

  expect(
    missing,
    'Run `pnpm cf-typegen` after copying wrangler.example.jsonc to wrangler.jsonc, then commit the result.',
  ).toEqual([])
})
