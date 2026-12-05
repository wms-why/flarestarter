import { test, expect } from 'vitest'
import { pluralize, renderRich } from '@/features/i18n/provider'

test('pluralize：按 Intl.PluralRules 选类别并插值', () => {
  const forms = { one: '{count} item', other: '{count} items' }
  expect(pluralize(forms, 1, 'en')).toBe('1 item')
  expect(pluralize(forms, 2, 'en')).toBe('2 items')
  expect(pluralize(forms, 0, 'en')).toBe('0 items')
})

test('pluralize：缺类别时回退 other', () => {
  expect(pluralize({ other: '{count} 个' }, 1, 'zh')).toBe('1 个')
})

test('renderRich：白名单标签变节点，未知标签原样保留', () => {
  const nodes = renderRich('Ship it <hl>tonight</hl>.')
  expect(nodes[0]).toBe('Ship it ')
  expect(typeof nodes[1]).toBe('object')
  expect(nodes[2]).toBe('.')
  // 未知标签不解析（宁可露出，也不静默吞掉）
  expect(renderRich('a <b>c</b>').join('')).toBe('a <b>c</b>')
})
