/**
 * The single source of truth for a test D1 schema.
 *
 * Workers-pool tests used to carry hand-written copies of the
 * migrations (`applyAuthSchema`, `applyBillingSchema`, `applyCreditsSchema`).
 * Every one of them drifted: they missed columns added by a later migration, or
 * re-declared a table with defaults the real table does not have — so a test
 * could pass against a schema production would never create. `src/architecture
 * .node.test.ts` now forbids hand-written DDL in `src/**` outright.
 *
 * Instead the migrations themselves are the fixture. They are pulled in at build
 * time with `import.meta.glob(..., { query: '?raw', eager: true })`: the Workers
 * pool runs this module inside Miniflare, where `node:fs` cannot read arbitrary
 * paths, but a Vite glob is resolved by the bundler before the worker ever
 * starts. That keeps `drizzle/*.sql` the only place a table is defined.
 */
const MIGRATION_SQL = import.meta.glob<string>('../../drizzle/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
})

/** Drizzle's separator between statements in a generated migration file. */
const STATEMENT_BREAKPOINT = '--> statement-breakpoint'

/**
 * Migration files, in filename order (`0000_`, `0001_`, …).
 *
 * Sorting the glob keys is what makes ordering explicit: a glob returns an
 * object, and relying on its insertion order would silently depend on the
 * bundler.
 */
const MIGRATIONS: { name: string; statements: string[] }[] = Object.keys(MIGRATION_SQL)
  .sort()
  .map((path) => ({
    name: path.slice(path.lastIndexOf('/') + 1),
    statements: MIGRATION_SQL[path]
      .split(STATEMENT_BREAKPOINT)
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0),
  }))

if (MIGRATIONS.length === 0) {
  // A silent zero-migration run would create no tables and fail later with
  // "no such table", which reads as a broken test rather than a broken glob.
  throw new Error(
    "src/db/test-db.ts found no *.sql migrations under drizzle/ — the import.meta.glob path is wrong.",
  )
}

/**
 * Guards against re-running the DDL.
 *
 * Migrations create tables without `IF NOT EXISTS`, and a test file calls
 * `applyMigrations` from several `beforeAll` blocks (auth + billing + credits).
 * The flag is per module instance, and the Workers pool gives every test file
 * its own isolate — so it means "this test file's database already has the
 * schema", which is exactly the right granularity.
 */
let applied = false

/**
 * Create every table the app's migrations create, in migration order.
 *
 * Idempotent within a test file: extra calls are no-ops. Use
 * {@link resetTestDb} when a test needs an empty database mid-file.
 */
export async function applyMigrations(d1: D1Database): Promise<void> {
  if (applied) return

  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      try {
        await d1.prepare(statement).run()
      } catch (error) {
        // Point at the file and the statement: D1's error text says "near …",
        // which is unhelpful when 60 statements ran before it.
        throw new Error(
          `Failed to apply ${migration.name}:\n${statement.slice(0, 400)}\n\n${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }
  }

  applied = true
}

/**
 * Drop every table and re-apply the migrations — a clean slate without a
 * subprocess (`pnpm db:reset:local` needs the wrangler CLI; this does not).
 *
 * D1 refuses `PRAGMA foreign_keys` writes (“not authorized: SQLITE_AUTH”), so
 * the drops cannot be wrapped in a pragma sandwich. Instead they are retried in
 * passes: dropping a child is always safe, and the first pass that fails is a
 * parent whose children still have rows. A few passes converge, and if nothing
 * can be dropped the real error is re-thrown instead of looping forever.
 */
export async function resetTestDb(d1: D1Database): Promise<void> {
  const { results } = await d1
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
    .all<{ name: string }>()

  const remaining = new Set(results.map((row) => row.name))
  let lastError: unknown
  while (remaining.size > 0) {
    let progressed = false
    for (const name of [...remaining]) {
      try {
        await d1.prepare(`DROP TABLE IF EXISTS "${name}"`).run()
        remaining.delete(name)
        progressed = true
      } catch (error) {
        // A parent with live children: retry after this pass drops them.
        lastError = error
      }
    }
    if (!progressed) {
      throw new Error(
        `resetTestDb could not drop ${[...remaining].join(', ')}: ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }`,
      )
    }
  }

  applied = false
  await applyMigrations(d1)
}
