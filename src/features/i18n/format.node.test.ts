import { test, expect } from 'vitest'
import { formatDate, formatNumber } from '@/features/i18n/format'

test('formatNumber：按语言分组，而不是运行环境默认语言', () => {
  expect(formatNumber(1234567, 'en')).toBe('1,234,567')
  // zh-CN 的 Intl 分组同样是逗号；断言它确实按显式 BCP-47 格式化且不抛错
  expect(formatNumber(1234567, 'zh')).toBe('1,234,567')
  expect(formatNumber(0, 'en')).toBe('0')
})

test('formatDate：UTC 且确定性（SSR 与浏览器结果一致）', () => {
  // 深夜 UTC 在这两个时区会落到不同日期——固定 UTC 后必须总是 2026-07-04。
  const date = new Date('2026-07-04T03:16:00Z')
  expect(formatDate(date, 'en')).toBe('Jul 4, 2026')
  expect(formatDate(date, 'zh', { dateStyle: 'short' })).toBe('2026/7/4')
  // 字符串/时间戳输入同样处理
  expect(formatDate('2026-07-04T23:59:59Z', 'en')).toBe('Jul 4, 2026')
  expect(formatDate(date.getTime(), 'en')).toBe('Jul 4, 2026')
  expect(formatDate('not-a-date', 'en')).toBe('—')
})

test('formatDate：显式 options 仍默认 UTC', () => {
  const date = new Date('2026-07-04T23:30:00Z')
  expect(formatDate(date, 'en', { year: 'numeric', month: '2-digit', day: '2-digit' })).toContain('07/04/2026')
})
