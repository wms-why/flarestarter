import { describe, expect, test } from 'vitest'

import { ENV_FILES, envFileFor, envModeFor } from './env-file'

/**
 * 「构建期配置只有两份，名字固定」这条规范的门禁：改了映射或文件名，这里先红。
 * 真实文件的选择逻辑在 `vite.config.ts`，它只调这一个函数，所以这条测试
 * 等价于测「哪个 mode 读哪个文件」。
 */
describe('env 文件约定', () => {
  test('只有两份配置，名字是 .env.dev / .env.prod', () => {
    expect(ENV_FILES).toEqual({ dev: '.env.dev', prod: '.env.prod' })
  })

  test('vite dev 读 .env.dev', () => {
    expect(envModeFor('development')).toBe('dev')
    expect(envFileFor('development')).toBe('.env.dev')
  })

  test('vite build 读 .env.prod', () => {
    expect(envModeFor('production')).toBe('prod')
    expect(envFileFor('production')).toBe('.env.prod')
  })

  test('自定义 build mode 也读 .env.prod（不落回 dev）', () => {
    expect(envFileFor('preview')).toBe('.env.prod')
    expect(envFileFor('something-else')).toBe('.env.prod')
  })

  test('没有第三种文件，Vite 惯用名一个都不许出现', () => {
    const names = Object.values(ENV_FILES)
    expect(names).toHaveLength(2)
    for (const banned of ['.env', '.env.local', '.env.production', '.env.development']) {
      expect(names).not.toContain(banned)
    }
  })
})
