import type { Locale } from '../locale'
import { en, type Dict } from './en'
import { zh } from './zh'

/** 全站字典（合并视图）。只给测试、SEO helper 和 server 模块用；
 *  客户端页面走 `slices.ts` 的按需加载，不要 import 这个。 */
export const dictionaries: Record<Locale, Dict> = { en, zh }
