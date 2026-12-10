/**
 * Types for `scripts/db-name.mjs`, so the `.node.test.ts` gate can import the
 * real implementation instead of a re-implementation. TypeScript resolves a
 * `./x.mjs` import to `./x.d.mts`.
 */

export interface ResolveDbNameOptions {
  /** Named environment to read (`--env production`). Absent = top-level config. */
  env?: string
  wranglerPath?: string
  packagePath?: string
}

export function stripJsonComments(text: string): string
export function resolveDbName(options?: ResolveDbNameOptions): string
export const DEFAULT_DB_NAME: string
