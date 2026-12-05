import { defaultLocale, locales, normalizeLocale } from '@/features/i18n/locale'

export type ChangelogRaw = {
  info: { path: string }
  title: string
  description?: string
  date: string
  version: string
  published?: boolean
}

export type ChangelogMeta = {
  path: string
  title: string
  description?: string
  date: string
  version: string
}

/** Filter a fumadocs changelog collection by locale (`.<locale>` filename suffix), drop unpublished, sort newest first. */
export function selectChangelog(entries: ChangelogRaw[], locale: string): ChangelogMeta[] {
  const loc = normalizeLocale(locale)
  // 默认语言的文件没有语言后缀（或带 `.{defaultLocale}`）；其余语言必须带自己的后缀。
  // 不从 `locale === 'zh'` 推——加第三种语言时这里不用再改。
  const otherLocales = locales.filter((l) => l !== defaultLocale)
  const matches = (path: string) =>
    loc === defaultLocale
      ? !otherLocales.some((l) => path.includes(`.${l}`))
      : path.includes(`.${loc}`)
  return entries
    .filter((e) => matches(e.info.path))
    .filter((e) => e.published !== false)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
    .map((e) => ({ path: e.info.path, title: e.title, description: e.description, date: e.date, version: e.version }))
}
