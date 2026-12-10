/**
 * 构建期配置文件名 —— 每个环境一份，名字固定，不许再增加第三种。
 *
 * - `vite dev`（Vite mode `development`）读 `.env.dev`
 * - `vite build`（Vite mode `production`，以及任何自定义 build mode）读 `.env.prod`
 *
 * `.env` / `.env.local` / `.env.production` 这类 Vite 惯用名 **不生效**：`vite.config.ts`
 * 只把 mode 归一成 `dev` / `prod` 再交给 `loadEnv`。规则见仓库根 `AGENTS.md`，
 * 示例文件是同目录上层的 `.env.dev.example` / `.env.prod.example`。
 */
export const ENV_FILES = {
  dev: '.env.dev',
  prod: '.env.prod',
} as const

export type EnvMode = keyof typeof ENV_FILES

/** Vite mode → 配置文件后缀。只有 `development` / `dev` 算开发，其余都算生产。 */
export function envModeFor(mode: string): EnvMode {
  return mode === 'development' || mode === 'dev' ? 'dev' : 'prod'
}

/** 该 mode 下要读的文件名（相对 `apps/web`）。 */
export function envFileFor(mode: string): string {
  return ENV_FILES[envModeFor(mode)]
}
