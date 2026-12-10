import { test, expect } from './fixtures/console'
import { en } from '../src/features/i18n/dictionaries/en'
import { zh } from '../src/features/i18n/dictionaries/zh'
import { namespaces } from '../src/features/i18n/checks'

/**
 * 双语页面冒烟：文案真的渲染出来了，而不是把 key 打上屏。
 *
 * 扫描每个文本节点（跳过 <code>/<pre>：文档与更新日志里会出现 key 形示例），
 * 命中 `namespace.some.key` 就失败。再核对 `<html lang>` 与 `<title>`：
 * 中文页面的标题必须含中文——这一条专门抓「head 里写死英文」的回归。
 */
const ROUTES = ['/', '/pricing', '/login', '/terms', '/privacy']

/**
 * key 形文本：`namespace.something`，至少两段。
 *
 * namespace 列表直接从字典推导——写死一份的话，加了新切片就静默失效（漏掉的 namespace
 * 永远不会被这条用例检查到）。深度也从「三段」放宽到「两段」：`marketing.heroTitle` 这种
 * 两段 key 才是漏 key 时最常见的形状。
 */
const KEY_LIKE = new RegExp(
  `\\b(?:${namespaces(en).join('|')})\\.[a-z][\\w]*(?:\\.[\\w]+)*\\b`,
  'g',
)

for (const locale of ['en', 'zh'] as const) {
  const prefix = locale === 'zh' ? '/zh' : ''

  for (const path of ROUTES) {
    const url = `${prefix}${path}` === '' ? '/' : `${prefix}${path}`

    test(`${url} 渲染完整文案（${locale}）`, async ({ page }) => {
      await page.goto(url)

      expect(await page.evaluate(() => document.documentElement.lang)).toBe(locale)

      const title = await page.title()
      expect(title.length).toBeGreaterThan(0)
      if (locale === 'zh') expect(title).toMatch(/[\u4e00-\u9fff]/)

      const leaked = await page.evaluate((pattern) => {
        const re = new RegExp(pattern, 'g')
        const hits: string[] = []
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const parent = node.parentElement
          if (!parent) continue
          if (parent.closest('code, pre, script, style')) continue
          const text = node.textContent ?? ''
          for (const m of text.matchAll(re)) hits.push(m[0])
        }
        return hits
      }, KEY_LIKE.source)
      expect(leaked).toEqual([])
    })
  }
}

/**
 * SPA 导航也要带上目标页的切片。
 *
 * 整页加载走 SSR（hydrate 时复用序列化的 context），**客户端导航**才会重跑
 * `beforeLoad` 并按新页的 `staticData.copy` 动态 import。这条用例专门守住那条路径：
 * 从首页点进定价页，正文必须立刻是中文文案，而不是 key 或上一页的字典。
 *
 * 断言不写死文案：只认稳定的 `href`，再拿 `billing` 切片在 `zh` 字典里的**实际值**
 * 比对 h1 与 FAQ。这样 fork 把中文文案全部换掉也不会红，而「切片没被动态加载」
 * （h1 变成 key、上一页字典或空）一定会红。
 */
test('客户端导航切换页面时按需加载切片（zh）', async ({ page }) => {
  await page.goto('/zh')
  // 按 href 导航，不按链接文案：文案属于可定制的字典，路由不是。
  await page.locator('a[href="/zh/pricing"]').first().click()
  await page.waitForURL('**/zh/pricing')

  expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText(zh.billing.pricingTitle)
  await expect(page.getByText(zh.billing.faq.free.q)).toBeVisible()
})
