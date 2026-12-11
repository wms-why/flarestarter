import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { resolveDbName } from '../scripts/db-name.mjs'

/**
 * Admin console sweep: the auth gate plus a light + dark visual pass over
 * `/admin/users`, and the per-user detail drawer.
 *
 * Why e2e: the drawer, the theme toggle and the "gate 404s instead of
 * redirecting" behaviour only exist with a real browser against a real Worker.
 * Vitest covers the gate's logic (`admin-revocation.workers.test.ts`); this file
 * covers that the page actually renders for an admin and refuses everyone else.
 *
 * Auth: nobody gets a password in this repo, so the spec creates its own
 * accounts. Admin-ness comes from `ADMIN_EMAILS` (the gate's single source of
 * truth — the DB `role` column is only a cache), which means the spec reads the
 * address out of `.dev.vars` instead of hardcoding one. With `ADMIN_EMAILS`
 * empty every visitor gets a 404 on `/admin/*`, so the sweep is skipped and only
 * the gate test runs.
 *
 * Verification is a dev-only shortcut: the row is marked verified straight in
 * the local D1 (`wrangler d1 execute --local`) rather than scraping the
 * verification link out of the dev-server console.
 *
 * better-auth rejects these POSTs without an `Origin` header.
 */

const PASSWORD = 'password12345'
const SHOTS = 'e2e/screenshots'
const FALLBACK_ORIGIN = 'http://localhost:3000'

/**
 * D1 库名从 `wrangler.jsonc` 读，不在用例里写死。
 *
 * `pnpm e2e` 的 cwd 是 `apps/web`（`playwright test` 在包的根目录跑），所以这两条
 * 路径就是包内配置；下游 fork 把库名改成自己的名字后，这条 SQL 仍然打在**真库**上，
 * 而不是一个硬编码的模板库名。
 */
const DB_NAME = resolveDbName({
  wranglerPath: path.resolve('wrangler.jsonc'),
  packagePath: path.resolve('package.json'),
})

/**
 * 第一个管理员邮箱：`E2E_ADMIN_EMAIL`（临时覆盖）优先，其次 `.dev.vars` 的
 * `ADMIN_EMAILS`。读不到就是 `null` —— 调用方据此跳过扫码用例。
 */
function firstAdminEmail(): string | null {
  const override = process.env.E2E_ADMIN_EMAIL?.trim()
  if (override) return override

  let raw: string
  try {
    raw = fs.readFileSync(path.resolve('.dev.vars'), 'utf8')
  } catch {
    return null
  }
  const line = raw.split(/\r?\n/).find((l) => /^\s*ADMIN_EMAILS\s*=/.test(l))
  const value = (line?.slice(line.indexOf('=') + 1) ?? '').trim().replace(/^["']|["']$/g, '')
  return value.split(',').map((e) => e.trim()).filter(Boolean)[0] ?? null
}

const ADMIN_EMAIL = firstAdminEmail()
const ADMIN = { email: ADMIN_EMAIL ?? 'e2e-admin@example.com', password: PASSWORD, name: 'E2E Admin' }

function localD1(command: string): void {
  const sql = command.replace(/"/g, '\\"')
  try {
    execSync(`npx wrangler d1 execute ${DB_NAME} --local --command "${sql}"`, { stdio: 'pipe' })
  } catch (e) {
    const err = e as { stderr?: Buffer | string; message?: string }
    const detail = err.stderr ? err.stderr.toString() : (err.message ?? String(e))
    throw new Error(`local D1 "${DB_NAME}" rejected: ${sql}\n${detail}`)
  }
}

/** 建号（或复用已存在的号）+ 直接改库标记已验证。 */
async function signUpVerified(
  context: BrowserContext,
  origin: string,
  user: { email: string; password: string; name: string },
): Promise<void> {
  const res = await context.request.post(`${origin}/api/auth/sign-up/email`, {
    headers: { origin },
    data: user,
  })
  // 422 = 已经在库里（重跑），下面只关心「能不能登录」。
  if (!res.ok() && res.status() !== 422) {
    throw new Error(`sign-up ${user.email} failed: ${res.status()} ${await res.text()}`)
  }
  localD1(`UPDATE user SET email_verified = 1 WHERE email = '${user.email}'`)
}

async function signIn(
  context: BrowserContext,
  origin: string,
  user: { email: string; password: string },
): Promise<void> {
  const res = await context.request.post(`${origin}/api/auth/sign-in/email`, {
    headers: { origin },
    data: { email: user.email, password: user.password },
  })
  expect(
    res.ok(),
    `sign-in as ${user.email} should succeed — if this account already exists locally with ` +
      `another password, rename it or point E2E_ADMIN_EMAIL at a fresh address`,
  ).toBeTruthy()
  // context.request / page 共享同一个 cookie jar，页面随即就是已登录态。
}

/**
 * 切到浅色；点一次没反应就再点（见用例里的水合说明）。
 *
 * `aria-label` 来自 i18n core 的 `common.toggleTheme`（路由没有 locale 前缀 → en）。
 */
async function toggleToLight(page: Page): Promise<void> {
  const toggle = page.getByRole('button', { name: 'Toggle theme' })
  await expect
    .poll(
      async () => {
        await toggle.click()
        return page.locator('html').evaluate((el) => el.classList.contains('dark'))
      },
      { message: '主题没切到浅色：按钮可能还没水合，或者 aria-label 的文案变了' },
    )
    .toBe(false)
}

test('a signed-in non-admin gets a 404 on /admin/users (not a redirect)', async ({
  page,
  context,
  baseURL,
}) => {
  const origin = (baseURL ?? FALLBACK_ORIGIN).replace(/\/$/, '')
  const user = { email: 'e2e-non-admin-user@example.com', password: PASSWORD, name: 'E2E Non Admin' }

  await signUpVerified(context, origin, user)
  await signIn(context, origin, user)

  // `adminMiddleware` 对非管理员是 notFound()：关掉的 URL 不留痕迹，也不 redirect
  // 到登录页（那样等于告诉对方「这里有东西」）。
  const res = await page.goto('/admin/users')
  expect(res?.status(), 'non-admin must be refused with 404').toBe(404)
})

test.describe('admin sweep', () => {
  test.skip(
    !ADMIN_EMAIL,
    'ADMIN_EMAILS 为空：在 apps/web/.dev.vars 里填一个你自己的邮箱（或设 E2E_ADMIN_EMAIL）再跑，' +
      '详细说明见 e2e/README.md',
  )

  test('admin /admin/users — light + dark screenshots and the detail drawer', async ({
    page,
    context,
    baseURL,
  }) => {
    const origin = (baseURL ?? FALLBACK_ORIGIN).replace(/\/$/, '')
    await signUpVerified(context, origin, ADMIN)
    await signIn(context, origin, ADMIN)

    // 默认深色，但 `__root` 的预绘制脚本会把「没有 theme cookie + 系统偏好浅色」
    // 翻成浅色，而无头浏览器默认正是浅色。显式模拟深色，让这次扫描可重复。
    await page.emulateMedia({ colorScheme: 'dark' })

    // 用搜索把自己那一行收窄出来：库里可能有很多用户，种子用户也未必在第一页。
    const res = await page.goto(`/admin/users?q=${encodeURIComponent(ADMIN.email)}`)
    expect(res?.status(), `${ADMIN.email} 应当被 ADMIN_EMAILS 放行`).toBe(200)

    // 精确匹配 email 单元格：`hasText` 是子串匹配，`a@example.com` 会连带命中
    // `x-a@example.com` 这类账号，行的数量就不可预期了。
    const row = page.getByRole('row').filter({ has: page.getByText(ADMIN.email, { exact: true }) })
    await expect(row).toHaveCount(1)
    await expect(row).toBeVisible()

    // 深色（默认）截图
    await expect(page.locator('html')).toHaveClass(/dark/)
    await page.screenshot({ path: `${SHOTS}/admin-users-dark.png`, fullPage: true })

    // 切浅色再截一张。这一次点击同时充当「页面已经水合」的探针：
    // SSR 出来的按钮在水合前一模一样，点上去是静默 no-op（Playwright 的 auto-wait
    // 只保证可见/可点，不知道 onClick 有没有挂上），所以要点了再看结果。
    // 水合一旦确认，下面的行点击就不必再等。
    await toggleToLight(page)
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    await page.screenshot({ path: `${SHOTS}/admin-users-light.png`, fullPage: true })

    // 点行开详情抽屉（vaul → role="dialog"），Esc 关掉——两步都不依赖文案。
    await row.click()
    const drawer = page.getByRole('dialog')
    await expect(drawer).toBeVisible()
    await expect(drawer).toContainText(ADMIN.email)
    // vaul 是滑入动画：`toBeVisible()` 成立的瞬间抽屉还在屏幕右边一点点，直接截图会
    // 拍到半拉开的抽屉。等它贴齐右边缘（x + width == 视口宽）再截。
    await expect
      .poll(
        async () => {
          const box = await drawer.boundingBox()
          if (!box) return null
          const viewport = await page.evaluate(() => window.innerWidth)
          return Math.round(box.x + box.width - viewport)
        },
        { message: '抽屉没有滑到位：桌面端应当贴齐视口右边缘' },
      )
      .toBe(0)
    await page.screenshot({ path: `${SHOTS}/admin-users-drawer-light.png`, fullPage: true })

    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()
  })
})
