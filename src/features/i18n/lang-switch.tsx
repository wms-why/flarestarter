import { useRouter } from '@tanstack/react-router'
import { Globe } from 'lucide-react'
import { LOCALE_META, locales, localizePath, stripLocalePrefix, type Locale } from './locale'
import { useTranslation } from './provider'

/**
 * 语言切换器。
 *
 * - 2 种语言时渲染成紧凑的切换按钮（一眼看到另一个语言，一次点击切换）；
 * - 3 种及以上时退化成下拉菜单，避免顶栏按钮无限变长。
 *
 * 展示名来自 `LOCALE_META`，不在这里写死「中文 / EN」。
 */
export function LangSwitch() {
  const router = useRouter()
  const { locale, t } = useTranslation()

  function switchTo(target: Locale) {
    if (target === locale) return
    // Read the current path/search/hash as plain strings (the handler only runs
    // client-side). useLocation().search is a null-prototype object that throws
    // on string coercion, so we use window.location here instead.
    const { pathname, search, hash } = window.location
    // 只剥已注册 locale 的前缀：`/ai/chat` 这类两字母路由不会被误伤。
    const rest = stripLocalePrefix(pathname)
    const href = localizePath(target, rest) + search + hash
    // 持久化语言偏好：auth 邮件（验证/重置）按此 cookie 选语言（见 localeFromRequest），
    // 否则 zh 用户在英文浏览器上会收到英文邮件。
    document.cookie = `locale=${target}; path=/; max-age=31536000; samesite=lax`
    router.navigate({ href, replace: true } as never)
  }

  if (locales.length > 2) {
    return (
      <label className="inline-flex h-[38px] items-center gap-1.5 rounded-lg border border-transparent px-2.5 text-sm font-semibold text-fg-2 transition-colors hover:bg-bg-alt hover:text-foreground">
        <Globe size={17} />
        <select
          aria-label={t('common.language')}
          value={locale}
          onChange={(e) => switchTo(e.target.value as Locale)}
          className="bg-transparent font-semibold outline-none"
        >
          {locales.map((l) => (
            <option key={l} value={l}>
              {LOCALE_META[l].label}
            </option>
          ))}
        </select>
      </label>
    )
  }

  return (
    <div
      role="group"
      aria-label={t('common.language')}
      className="inline-flex h-[38px] items-center gap-0.5 rounded-lg border border-transparent px-1 text-sm font-semibold text-fg-2"
    >
      <Globe size={17} className="mx-1.5" />
      {locales.map((l) => (
        <button
          key={l}
          type="button"
          onClick={() => switchTo(l)}
          aria-pressed={l === locale}
          className={`rounded-md px-2.5 py-1 transition-colors ${
            l === locale
              ? 'bg-bg-alt text-foreground'
              : 'text-fg-2 hover:bg-bg-alt hover:text-foreground'
          }`}
        >
          {LOCALE_META[l].label}
        </button>
      ))}
    </div>
  )
}
