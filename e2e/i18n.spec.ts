import { test, expect } from './fixtures/console'
import { en } from '../src/features/i18n/dictionaries/en'
import { namespaces } from '../src/features/i18n/checks'

/**
 * 双语页面冒烟：文案真的渲染出来了，而不是把 key 打上屏。
 *
 * 扫描每个文本节点（跳过 <code>/<pre>：文档与更新日志里会出现 key 形示例），
 * 命中 `namespace.some.key` 就失败。再核对 `<html lang>` 与 `<title>`：
 * 中文页面的标题必须含中文——这一条专门抓「head 里写死英文」的回归。
 */
const ROUTES = ['/', '/pricing', '/waitlist', '/sponsor', '/changelog', '/login', '/terms', '/privacy']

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
 */
test('客户端导航切换页面时按需加载切片（zh）', async ({ page }) => {
  await page.goto('/zh')
  await page.getByRole('link', { name: '定价' }).first().click()
  await page.waitForURL('**/zh/pricing')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('开源核心')
  await expect(page.getByText('免费档具体包含什么？')).toBeVisible()
})
