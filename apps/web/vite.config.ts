import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import mdx from 'fumadocs-mdx/vite'
import { devtools } from '@tanstack/devtools-vite'

import { tanstackStart } from '@tanstack/react-start/plugin/vite'

import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cloudflare } from '@cloudflare/vite-plugin'

import { GA_CONNECT_HOSTS, GA_SCRIPT_HOSTS } from './src/features/analytics/csp-hosts'
import { envModeFor } from './src/lib/env-file'

/**
 * 配置文件名按环境固定：`.env.dev` / `.env.prod`（映射与门禁见 `src/lib/env-file.ts`）。
 *
 * Vite 的 `loadEnv(mode, dir, prefix)` 用 mode 拼文件名（`.env.[mode]`），所以先把
 * Vite 的 mode 归一成这两个后缀：`vite dev`(development) → `dev`，其余
 * （`vite build` 的 production、以及任何自定义 build mode）→ `prod`。
 * 只有这两份文件被读，`.env` / `.env.local` / `.env.production` 都不参与。
 */
/**
 * Google Analytics 4 measurement id — a BUILD-time value.
 *
 * It is read from the shell environment or `.env.dev` / `.env.prod`, never
 * from `.dev.vars`: a Cloudflare var only exists once the worker is running,
 * which is too late to keep the analytics loader out of the bundle.
 *
 * The id is inlined as a literal, so an empty value is dead code the bundler
 * removes — an unconfigured build ships no GA code at all (see
 * `src/features/analytics/`).
 */
function gaMeasurementId(mode: string): string {
  const env = loadEnv(envModeFor(mode), process.cwd(), 'GA_')
  return (env.GA_MEASUREMENT_ID ?? '').trim()
}

/**
 * 品牌值 —— 同样是 BUILD-time 值，见 `src/lib/brand.ts` 的说明。
 *
 * 缺省回落到模板自己的名字，保证「没配过 `.env.dev` / `.env.prod`」的构建行为与
 * 改造前完全一致。这就是下游 fork 后唯一要改的配置面：4 个环境变量。
 */
function brandValue(mode: string) {
  const env = loadEnv(envModeFor(mode), process.cwd(), 'APP_')
  const read = (key: string, fallback: string) => (env[key] ?? '').trim() || fallback
  return {
    appName: read('APP_NAME', 'FlareStarter'),
    appUrl: read('APP_URL', 'https://flarestarter.example.com'),
    // 默认指向模板仓库，而不是空串：模板自己不配也要有仓库链接。下游要隐藏就设
    // 一个占位值（`read()` 把空白当未配置，无法用空串表达「无仓库」）。
    appGithubUrl: read('APP_GITHUB_URL', 'https://github.com/flarestarter/flarestarter'),
    appLegalName: read('APP_LEGAL_NAME', read('APP_NAME', 'FlareStarter')),
  }
}

/**
 * i18n 模块清单 —— 体积门禁的**唯一可信来源**。
 *
 * `manifest.json` 只列 chunk 入口，静态内联进别的 chunk 的模块（`core/en.ts`、误
 * 静态 import 的 `email/i18n/*.ts`）永远不会成为 manifest 的顶层 key，于是
 * `check-i18n-budget.mjs` 的正则检查会「真空通过」。这里在 `generateBundle`
 * 时把真实的 chunk → modules 映射写出来，门禁就能看到内联模块。
 *
 * 只收 i18n 相关模块（体积小、不会把整张 module graph 写进 dist）。
 */
function i18nModuleManifest(): Plugin {
  const I18N_MODULE_RE = /(?:^|\/)src\/features\/(?:[^/]+\/)?i18n\//
  return {
    name: 'i18n-module-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      // 只处理 client 构建；ssr 环境也会跑到这里。
      if (this.environment?.name && this.environment.name !== 'client') return
      const chunks: Record<string, { bytes: number; modules: string[] }> = {}
      const root = process.cwd() + '/'
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue
        const modules = Object.keys(output.modules)
          .map((id) => (id.startsWith(root) ? id.slice(root.length) : id).replace(/\?.*$/, ''))
          .filter((id) => I18N_MODULE_RE.test(id))
        chunks[output.fileName] = { bytes: Buffer.byteLength(output.code), modules }
      }
      this.emitFile({
        type: 'asset',
        fileName: '.vite/i18n-modules.json',
        source: JSON.stringify({ chunks }, null, 2),
      })
    },
  }
}

const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url))

export default defineConfig(({ mode }) => {
  const gaId = gaMeasurementId(mode)
  const brand = brandValue(mode)
  return {
    resolve: {
      tsconfigPaths: true,
      alias: {
        // Without a measurement id the GA loader is replaced by a no-op stub,
        // so the analytics code never even enters the module graph — nothing
        // GA-related ends up in `dist/`. With an id, the real loader is used.
        '@/features/analytics/ga-loader': src(
          gaId ? 'features/analytics/ga-loader.ts' : 'features/analytics/ga-loader.stub.ts',
        ),
      },
    },
    define: {
      // Literal, so `if (!GA_MEASUREMENT_ID)` folds away at build time.
      'import.meta.env.GA_MEASUREMENT_ID': JSON.stringify(gaId),
      // The CSP allow-list for Google — empty when GA4 is not shipped, so an
      // unconfigured build doesn't even carry the hostnames.
      'import.meta.env.GA_SCRIPT_HOSTS': JSON.stringify(gaId ? GA_SCRIPT_HOSTS : []),
      'import.meta.env.GA_CONNECT_HOSTS': JSON.stringify(gaId ? GA_CONNECT_HOSTS : []),
      // 品牌：同样内联成字面量，浏览器组件与 Worker 都能读（见 src/lib/brand.ts）。
      'import.meta.env.APP_NAME': JSON.stringify(brand.appName),
      'import.meta.env.APP_URL': JSON.stringify(brand.appUrl),
      'import.meta.env.APP_GITHUB_URL': JSON.stringify(brand.appGithubUrl),
      'import.meta.env.APP_LEGAL_NAME': JSON.stringify(brand.appLegalName),
    },
    build: {
      // i18n 预算门禁（scripts/check-i18n-budget.mjs）靠它判断哪些模块进了 entry。
      manifest: true,
    },
    plugins: [
      mdx(),
      devtools(),
      cloudflare({ viteEnvironment: { name: 'ssr' } }),
      tailwindcss(),
      tanstackStart({
        importProtection: {
          // auth.client.ts is isomorphic (guards window access internally);
          // allow server-side route files to import it.
          server: { excludeFiles: ['**/features/auth/auth.client.*'] },
        },
      }),
      viteReact(),
      i18nModuleManifest(),
    ],
  }
})
