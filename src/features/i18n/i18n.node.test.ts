import { test, expect } from 'vitest'
import {
  diffKeys,
  diffPlaceholders,
  emptyValues,
  malformedPlaceholders,
  placeholders,
  flatten,
  keyShapedValues,
  literalBrand,
  namespaces,
  sameAsBase,
} from './checks'
import { en, type Dict } from './dictionaries/en'
import { zh } from './dictionaries/zh'
import { lookup } from './locale'
import { APP_NAME } from '@/lib/brand'
import { FEEDBACK_STATUSES } from '@/features/feedback/feedback.shared'
import { sponsorConfig } from '@/features/sponsor/sponsor.config'
import { planTiers } from '@/features/billing/plans'
import { creditPacks } from '@/features/credits/credit-packs'

/** 两种语言里**故意**保持英文的条目（品牌词、专有名词、代码片段）。 */
const SAME_AS_EN_ALLOWED = [
  'common.appName', // '{app}' 占位符，两种语言都是它
  'seo.site.title', // 同上
  'sponsor.titleHl', // 同上
  'common.pro',
  'marketing.gitClone', // `git clone` 是命令
  'marketing.feature1Metric',
  'marketing.feature2Metric',
  'chrome.footerGithub',
  'chrome.footerTelegram',
  'chrome.footerX',
  'features.f6Title',
  'features.f7Title',
  'sponsor.githubPlaceholder',
] as const

const enEntries = flatten(en)
const zhEntries = flatten(zh)

test('两种语言 key 一一对应', () => {
  expect(diffKeys(enEntries, zhEntries)).toEqual([])
})

test('key 不重复', () => {
  const keys = enEntries.map((e) => e.key)
  expect(new Set(keys).size).toBe(keys.length)
})

test('值不为空（个别空心条目按 key 白名单放行）', () => {
  expect(emptyValues(enEntries)).toEqual([])
  // zh 的 heroTitlePost 故意为空：中文标题以「Cloudflare」收尾，不需要句号
  expect(emptyValues(zhEntries, ['marketing.heroTitlePost'])).toEqual([])
})

test('占位符逐 key 一致', () => {
  expect(diffPlaceholders(enEntries, zhEntries)).toEqual([])
})

// 类型层的 `Placeholders<S>` 认 `{…}` 里的任意内容，运行时只认 `/\{(\w+)\}/`——字典里写
// `{ name }` 会让调用点编译通过、界面上留着 `{ name }`。在数据侧把形状钉死。
test('占位符只允许 {word} 形状（类型层与运行时正则一致）', () => {
  const bad = [...enEntries, ...zhEntries].flatMap((e) =>
    malformedPlaceholders(e.value).map((p) => `${e.key} = ${JSON.stringify(p)}`),
  )
  expect(bad).toEqual([])
})

test('没有把 key 当文案渲染', () => {
  expect(keyShapedValues(enEntries)).toEqual([])
  expect(keyShapedValues(zhEntries)).toEqual([])
})

test('zh 里没有整句漏翻（允许清单外不得与 en 逐字相同）', () => {
  expect(sameAsBase(enEntries, zhEntries, SAME_AS_EN_ALLOWED)).toEqual([])
})

test('品牌名走 {app} 占位符，不写字面量', () => {
  expect(literalBrand([...enEntries, ...zhEntries], APP_NAME)).toEqual([])
})

test('顶层 namespace 与切片归属一致', () => {
  // 这张表是「namespace 属于哪个切片」的唯一真相；加 namespace 时同步 slices.ts。
  expect(namespaces(en)).toEqual([
    'admin',
    'agent',
    'app',
    'auth',
    'billing',
    'changelog',
    'chrome',
    'common',
    'credits',
    'email',
    'features',
    'feedback',
    'legal',
    'marketing',
    'rust',
    'seo',
    'sponsor',
    'storage',
    'waitlist',
  ])
})

test('动态 key 的取值域都有对应文案（新增状态不会渲染成 key）', () => {
  // feedback.status.{status}
  for (const s of FEEDBACK_STATUSES) {
    expect(lookup(en, `feedback.status.${s}`), `feedback.status.${s}`).toBeTruthy()
  }
  // sponsor.tiers.{nameKey}.{name,perks}
  const enKeys = new Set(enEntries.map((e) => e.key))
  for (const period of Object.values(sponsorConfig.tiers)) {
    for (const tier of period) {
      expect(lookup(en, `sponsor.tiers.${tier.nameKey}.name`), tier.nameKey).toBeTruthy()
      expect(enKeys.has(`sponsor.tiers.${tier.nameKey}.perks[0]`), tier.nameKey).toBe(true)
    }
  }
  // storage.{reason}（AvatarReason × client ∪ server）
  for (const reason of ['empty', 'type', 'size', 'noFile', 'failed']) {
    expect(lookup(en, `storage.${reason}`), reason).toBeTruthy()
  }
})

// 套餐与积分包自带 `{ en, zh }` 配置（不出现在合并字典里），所以它们躲过了上面
// 所有字典检查——这里补一套同样的校验：两种语言齐全、en 不含中文、占位符一致。
test('配置型双语文案（套餐 / 积分包）与字典同标准', () => {
  const problems: string[] = []
  const walk = (node: unknown, path: string) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`))
    const rec = node as Record<string, unknown>
    if (typeof rec.en === 'string' && typeof rec.zh === 'string') {
      if (!rec.en.trim() || !rec.zh.trim()) problems.push(`${path}: 有空值`)
      if (/[\u4e00-\u9fff]/.test(rec.en)) problems.push(`${path}: en 里混入了中文`)
      if (placeholders(rec.en).join() !== placeholders(rec.zh).join()) problems.push(`${path}: 占位符不一致`)
      for (const value of [rec.en, rec.zh]) {
        for (const p of malformedPlaceholders(value)) problems.push(`${path}: 占位符形状不合法 ${JSON.stringify(p)}`)
      }
      return
    }
    for (const [k, v] of Object.entries(rec)) walk(v, path ? `${path}.${k}` : k)
  }
  for (const tier of planTiers) walk(tier, `plan.${tier.id}`)
  for (const pack of creditPacks) walk(pack, `pack.${pack.id}`)
  expect(problems).toEqual([])
})

test('Dict 类型覆盖两种语言（编译期已保证，这里留一个运行时哨兵）', () => {
  const d: Dict = zh
  expect(d.common.appName).toBe('{app}')
})
