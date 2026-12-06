import { en as core } from '../core/en'
import { en as home } from '../slices/home/en'
import { en as account } from '../slices/account/en'
import { en as misc } from '../slices/misc/en'
import { en as auth } from '@/features/auth/i18n/en'
import { en as billing } from '@/features/billing/i18n/en'
import { en as credits } from '@/features/credits/i18n/en'
import { en as admin } from '@/features/admin/i18n/en'
import { en as sponsor } from '@/features/sponsor/i18n/en'
import { en as feedback } from '@/features/feedback/i18n/en'
import { en as email } from '@/features/email/i18n/en'
import type { Widen } from '../widen'

/**
 * 全站字典的**合并视图**——只在三处使用：`keys.ts` 推导 `TranslationKey`、
 * 测试做整表检查、`dictionaries` 的类型。页面运行时不再 import 它（切片按需加载）。
 *
 * namespace 互不重叠，所以浅合并即可；加新切片时在这里补一行。
 */
export const en = {
  ...core,
  ...home,
  ...account,
  ...misc,
  ...auth,
  ...billing,
  ...credits,
  ...admin,
  ...sponsor,
  ...feedback,
  ...email,
} as const

export type Dict = Widen<typeof en>
