import type { en as CoreEn } from './core/en'
import type { Locale } from './locale'
import type { Dict } from './dictionaries/en'

/** core 字典的类型（`core/en.ts` 的形状，zh 受它约束）。 */
export type CoreDict = typeof CoreEn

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

/**
 * core 字典按语言**动态**加载。
 *
 * 以前这里是 `locale === 'zh' ? coreZh : coreEn` 的静态 import——两种语言都被
 * 编进 entry chunk，英文读者也要下载中文的 chrome/SEO 文案。改成 loader 之后，
 * 只有当前语言那份 core 进入对应的 locale 布局 chunk。
 */
export const coreLoaders: Record<Locale, () => Promise<CoreDict>> = {
  en: () => import('./core/en').then((m) => m.en),
  zh: () => import('./core/zh').then((m) => m.zh as unknown as CoreDict),
}

const coreCache = new Map<Locale, Promise<CoreDict>>()

/** 加载 core（带模块级缓存）。 */
export function loadCore(locale: Locale): Promise<CoreDict> {
  let pending = coreCache.get(locale)
  if (!pending) {
    pending = coreLoaders[locale]()
    coreCache.set(locale, pending)
  }
  return pending
}

/**
 * 同一 `(locale, 切片集合)` 只加载/合并一次，并把**同一个对象引用**还给调用方。
 * 导航到声明了相同切片的另一条路由时，`I18nProvider` 的 memo 依赖不变化，
 * 因此不会重建 context、也不会让整棵子树重渲染。
 */
const copyCache = new Map<string, Promise<Partial<Dict>>>()

/** 并发加载一组切片并按 namespace 合并成一个 partial 字典。 */
export function loadCopy(locale: Locale, ids: readonly CopyId[]): Promise<Partial<Dict>> {
  const unique = [...new Set(ids)].sort()
  const key = `${locale}:${unique.join(',')}`
  let pending = copyCache.get(key)
  if (!pending) {
    pending = Promise.all(unique.map((id) => copyLoaders[id][locale]())).then(
      (modules) => Object.assign({}, ...modules) as Partial<Dict>,
    )
    copyCache.set(key, pending)
  }
  return pending
}
