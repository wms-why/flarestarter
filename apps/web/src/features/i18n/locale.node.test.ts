import { test, expect, vi } from 'vitest'
import {
  interpolate,
  lookup,
  translate,
  negotiateLocale,
  locales,
  defaultLocale,
  LOCALE_META,
  localeRouteParams,
  normalizeLocale,
  stripDefaultLocalePrefix,
  stripLocalePrefix,
} from '@/features/i18n/locale'
import { en } from '@/features/i18n/dictionaries/en'
import { dictionaries } from '@/features/i18n/dictionaries'
import { APP_NAME } from '@/lib/brand'

test('stripDefaultLocalePrefix：去掉 /en 前缀且保留 query 和 hash', () => {
  expect(stripDefaultLocalePrefix('/en/pricing?ref=x')).toBe('/pricing?ref=x')
  expect(stripDefaultLocalePrefix('/en/sponsor?status=success&session_id=cs_1')).toBe('/sponsor?status=success&session_id=cs_1')
  expect(stripDefaultLocalePrefix('/en/docs#setup')).toBe('/docs#setup')
  expect(stripDefaultLocalePrefix('/en')).toBe('/')
  expect(stripDefaultLocalePrefix('/en?a=1')).toBe('/?a=1')
  expect(stripDefaultLocalePrefix('/en/')).toBe('/')
})

test('translate 解析嵌套 key', () => {
  expect(translate(en, 'marketing.feature1Title')).toBe('Runs on Workers')
})
test('translate 插值 {name}', () => {
  expect(translate(en, 'billing.ctaChoosePlan', { name: 'Pro' })).toBe('Choose Pro')
})
// interpolate() 是给「不走 i18n 字典、但同样要嵌品牌名」的文案用的（套餐的
// LocalizedText 走的就是它）。它和 translate() 必须共享同一套 `{app}` 语义。
test('interpolate 独立解析 {app}，未知占位符原样保留', () => {
  expect(interpolate('White-label (no {app} branding)')).toBe(`White-label (no ${APP_NAME} branding)`)
  expect(interpolate('hello {who}')).toBe('hello {who}')
  expect(interpolate('{app} and {app}')).toBe(`${APP_NAME} and ${APP_NAME}`)
})
// 缺 key 不再静默回退：lookup 是「查得到吗」的原语，translate 在 DEV 直接抛错。
test('lookup：存在的 key 返回值，缺失返回 undefined', () => {
  expect(lookup(en, 'marketing.feature1Title')).toBe('Runs on Workers')
  expect(lookup(en, 'marketing.nope')).toBeUndefined()
})
test('translate 缺失 key 在 DEV 抛错（并先打 console.error）', () => {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
  // 故意造一个不存在的 key：类型层面用 `as` 绕开（真实代码里编译期就过不去）。
  expect(() => translate(en, 'marketing.nope' as unknown as 'common.appName')).toThrow(/missing translation key/)
  expect(spy).toHaveBeenCalledWith(expect.stringContaining('marketing.nope'))
  spy.mockRestore()
})
// 品牌名走全局插值：几十条文案里的 `{app}` 由 translate() 统一解析，调用点不必
// 记得传参。这两个用例分别锁住「不传参也要替换」和「显式传参仍可覆盖」。
test('translate 不传 params 时 {app} 也会被替换（无提前返回）', () => {
  expect(translate(en, 'common.appName')).toBe(APP_NAME)
  // 正文里的 {app} 同理：中英两个字典都要解析掉
  expect(translate(en, 'app.welcomeSub')).toBe(`Here's your ${APP_NAME} workspace.`)
  expect(translate(dictionaries.zh, 'app.welcomeSub')).toBe(`这是你的 ${APP_NAME} 工作区。`)
})
test('translate 调用点显式传的 app 覆盖全局默认值', () => {
  expect(translate(en, 'common.appName', { app: 'Acme' })).toBe('Acme')
  expect(translate(en, 'billing.ctaChoosePlan', { name: 'Pro', app: 'Acme' })).toBe('Choose Pro')
})
// 回归：`{...params}` 会把全局 `app` 覆盖成 undefined，而 `name in merged` 仍为真——
// 早先的实现因此把品牌名渲染成字面量 "undefined"。调用点的 app 常常来自可能为空的配置。
test('显式传 app: undefined 时回退全局品牌名（不渲染 "undefined"）', () => {
  expect(translate(en, 'common.appName', { app: undefined })).toBe(APP_NAME)
  expect(interpolate('{app} rocks', { app: undefined })).toBe(`${APP_NAME} rocks`)
  // 非全局参数显式传 undefined：保留占位符，而不是渲染 "undefined"
  expect(interpolate('hello {who}', { who: undefined })).toBe('hello {who}')
})
// 占位符参数是**类型**的一部分：少传、拼错、多传都由 `pnpm typecheck` 挡住。
// 下面几行在 vitest 里照常执行（断言运行时行为），真正的约束是 `@ts-expect-error`：
// 一旦类型放宽，这几条指令就会变成「未使用」而被 tsc 报错。
test('占位符参数在类型层强制（由 typecheck 拦截）', () => {
  expect(translate(en, 'billing.ctaChoosePlan', { name: 'Pro' })).toBe('Choose Pro')
  // @ts-expect-error 少传 {name}
  expect(translate(en, 'billing.ctaChoosePlan')).toBe('Choose {name}')
  // @ts-expect-error 占位符名拼错
  expect(translate(en, 'billing.ctaChoosePlan', { nam: 'Pro' })).toBe('Choose {name}')
  // @ts-expect-error 没有占位符的文案不接受参数
  expect(translate(en, 'common.free', { name: 'Pro' })).toBe('Free')
})

// 防回归：品牌参数化之后，字典里**任何**一条文案都不该把 `{app}` 原样漏到界面上
// （漏掉一条就会渲染出字面的 `{app}`，而且只有切到那个页面才看得见）。
test('全部字典文案都能解析掉 {app} 与 {name}', () => {
  const walk = (node: unknown, path: string, out: [string, string][]) => {
    if (typeof node === 'string') out.push([path, node])
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k, out)
    }
    return out
  }
  for (const locale of locales) {
    for (const [key, raw] of walk(dictionaries[locale], '', [])) {
      const resolved = interpolate(raw)
      expect(resolved, `${locale}:${key}`).not.toContain('{app}')
      // `{name}` 是调用方参数，不在全局表里，原样保留是正确行为——只断言它没被吃掉。
      if (raw.includes('{name}')) expect(resolved, `${locale}:${key}`).toContain('{name}')
    }
  }
})
test('negotiateLocale：cookie 优先', () => {
  expect(negotiateLocale('zh', 'en-US,en')).toBe('zh')
})
test('negotiateLocale：无 cookie 时按 accept-language', () => {
  expect(negotiateLocale(undefined, 'zh-CN,zh;q=0.9,en;q=0.8')).toBe('zh')
})
test('negotiateLocale：都不匹配回退默认', () => {
  expect(negotiateLocale('fr', 'fr-FR')).toBe(defaultLocale)
  expect(locales).toContain(defaultLocale)
})

// /^\/[a-z]{2}/ 会把 /ai、/go、/ui 这类真实路由误当语言前缀剥掉。只认注册过的 locale。
test('stripLocalePrefix：只剥已注册 locale，两字母路由不动', () => {
  expect(stripLocalePrefix('/zh/pricing')).toBe('/pricing')
  expect(stripLocalePrefix('/zh')).toBe('/')
  expect(stripLocalePrefix('/zh/')).toBe('/')
  expect(stripLocalePrefix('/ai/chat')).toBe('/ai/chat')
  expect(stripLocalePrefix('/go')).toBe('/go')
  expect(stripLocalePrefix('/ui/button')).toBe('/ui/button')
  expect(stripLocalePrefix('/pricing')).toBe('/pricing')
})

test('stripDefaultLocalePrefix：默认语言从 defaultLocale 派生（不是写死 /en）', () => {
  expect(defaultLocale).toBe('en')
  expect(stripDefaultLocalePrefix('/english')).toBe('/english')
  expect(stripDefaultLocalePrefix('/en')).toBe('/')
  expect(stripDefaultLocalePrefix('/en/')).toBe('/')
})

test('negotiateLocale：尊重 Accept-Language 的 q 权重', () => {
  expect(negotiateLocale(undefined, 'en-US;q=0.5, zh-CN;q=0.9')).toBe('zh')
  expect(negotiateLocale(undefined, 'zh;q=0.9, en;q=0.9')).toBe('zh') // 同权重保持请求顺序
  expect(negotiateLocale(undefined, 'en;q=0, zh;q=0.8')).toBe('zh') // q=0 表示不要
  expect(negotiateLocale(undefined, 'en;q=0, zh;q=0')).toBe(defaultLocale) // 全部拒绝 → 默认
})

test('normalizeLocale：常见输入归一，未知回退默认', () => {
  expect(normalizeLocale('zh')).toBe('zh')
  expect(normalizeLocale('zh-CN')).toBe('zh')
  expect(normalizeLocale('EN-us')).toBe('en')
  expect(normalizeLocale('fr')).toBe(defaultLocale)
  expect(normalizeLocale(undefined)).toBe(defaultLocale)
})

test('localeRouteParams：默认语言不带参数，其余带 locale', () => {
  expect(localeRouteParams(defaultLocale)).toEqual({})
  const other = locales.find((l) => l !== defaultLocale)
  if (other) expect(localeRouteParams(other)).toEqual({ locale: other })
})

test('LOCALE_META 覆盖全部语言且 BCP-47 / OG 形态正确', () => {
  for (const locale of locales) {
    expect(LOCALE_META[locale].label).toBeTruthy()
    expect(LOCALE_META[locale].bcp47).toMatch(/^[a-z]{2}-[A-Z]{2}$/)
    expect(LOCALE_META[locale].ogLocale).toMatch(/^[a-z]{2}_[A-Z]{2}$/)
  }
})
