import { en as coreEn } from './core/en'
import { zh as coreZh } from './core/zh'
import type { Locale } from './locale'
import type { Dict } from './dictionaries/en'

/**
 * 页面文案切片注册表。
 *
 * 每个切片一个 `{ en, zh }` 的**动态** import：路由在 `staticData.copy` 里声明
 * 自己要哪个切片，locale 布局的 `beforeLoad` 按目标路由收集并并发加载。已加载过
 * 的切片走模块缓存，SPA 导航不会重复请求。
 *
 * 邮件文案（`features/email/i18n`）是 server-only，不在表里——它不应该进任何
 * 客户端 chunk。
 */
export const copyLoaders = {
  home: {
    en: () => import('./slices/home/en').then((m) => m.en),
    zh: () => import('./slices/home/zh').then((m) => m.zh),
  },
  account: {
    en: () => import('./slices/account/en').then((m) => m.en),
    zh: () => import('./slices/account/zh').then((m) => m.zh),
  },
  misc: {
    en: () => import('./slices/misc/en').then((m) => m.en),
    zh: () => import('./slices/misc/zh').then((m) => m.zh),
  },
  auth: {
    en: () => import('@/features/auth/i18n/en').then((m) => m.en),
    zh: () => import('@/features/auth/i18n/zh').then((m) => m.zh),
  },
  billing: {
    en: () => import('@/features/billing/i18n/en').then((m) => m.en),
    zh: () => import('@/features/billing/i18n/zh').then((m) => m.zh),
  },
  credits: {
    en: () => import('@/features/credits/i18n/en').then((m) => m.en),
    zh: () => import('@/features/credits/i18n/zh').then((m) => m.zh),
  },
  admin: {
    en: () => import('@/features/admin/i18n/en').then((m) => m.en),
    zh: () => import('@/features/admin/i18n/zh').then((m) => m.zh),
  },
  sponsor: {
    en: () => import('@/features/sponsor/i18n/en').then((m) => m.en),
    zh: () => import('@/features/sponsor/i18n/zh').then((m) => m.zh),
  },
  feedback: {
    en: () => import('@/features/feedback/i18n/en').then((m) => m.en),
    zh: () => import('@/features/feedback/i18n/zh').then((m) => m.zh),
  },
} as const

export type CopyId = keyof typeof copyLoaders

export const copyIds = Object.keys(copyLoaders) as CopyId[]

/** core 永远随布局加载（chrome + SEO + 通用词）。 */
export function coreDict(locale: Locale) {
  return locale === 'zh' ? coreZh : coreEn
}

/** 并发加载一组切片并按 namespace 合并成一个 partial 字典。 */
export async function loadCopy(locale: Locale, ids: readonly CopyId[]): Promise<Partial<Dict>> {
  const unique = [...new Set(ids)]
  const modules = await Promise.all(unique.map((id) => copyLoaders[id][locale]()))
  return Object.assign({}, ...modules) as Partial<Dict>
}
