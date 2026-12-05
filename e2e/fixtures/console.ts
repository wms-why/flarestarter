import { test as base, expect } from '@playwright/test'

/**
 * 任何 console.error / 未捕获异常都让测试失败。
 *
 * i18n 的缺 key 在 DEV 下会 `console.error` + throw（见 `features/i18n/locale.ts`），
 * 所以「页面能打开」不足以证明文案齐全——必须把控制台也纳入断言。
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const errors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', (err) => errors.push(err.message))
    await use(page)
    expect(errors, '浏览器控制台不得有 error').toEqual([])
  },
})

export { expect }
