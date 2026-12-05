import * as React from 'react'
import { coreDict, type CopyId } from './slices'
import { translate, type Locale } from './locale'
import type { Dict } from './dictionaries/en'
import type { TranslationArgs, TranslationKey } from './keys'

/** 泛型函数类型：key 决定尾参（无占位符就不接受参数，有就必须传全）。 */
export type TFn = <K extends TranslationKey>(key: K, ...args: TranslationArgs<K>) => string

interface I18nValue {
  locale: Locale
  /** 当前页可用文案（core + 本页切片）。数组类文案只能经这里读。 */
  dict: Dict
  t: TFn
}

const I18nContext = React.createContext<I18nValue | null>(null)

/**
 * `copy` 来自 locale 布局的 `beforeLoad`（按目标路由的 `staticData.copy` 加载）。
 * 首帧渲染时字典已经在 context 里——不存在「先渲染 key、再等字典」的闪烁。
 */
export function I18nProvider({
  locale,
  copy,
  children,
}: {
  locale: Locale
  copy?: Partial<Dict>
  children: React.ReactNode
}) {
  const value = React.useMemo<I18nValue>(() => {
    // 浅合并即可：切片的 namespace 互不重叠（由测试保证）。
    const dict = { ...coreDict(locale), ...copy } as Dict
    const t: TFn = (key, ...args) => translate(dict, key, ...args)
    return { locale, dict, t }
  }, [locale, copy])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useTranslation() {
  const ctx = React.useContext(I18nContext)
  if (!ctx) throw new Error('useTranslation 必须在 I18nProvider 内使用')
  return ctx
}

/** 读字典本身（`string[]` 这类非字符串叶子只能这样拿）。 */
export function useDict(): Dict {
  return useTranslation().dict
}

export type { CopyId }
