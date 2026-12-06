import type { Dict } from './en'
import { zh as core } from '../core/zh'
import { zh as home } from '../slices/home/zh'
import { zh as account } from '../slices/account/zh'
import { zh as misc } from '../slices/misc/zh'
import { zh as auth } from '@/features/auth/i18n/zh'
import { zh as billing } from '@/features/billing/i18n/zh'
import { zh as credits } from '@/features/credits/i18n/zh'
import { zh as admin } from '@/features/admin/i18n/zh'
import { zh as sponsor } from '@/features/sponsor/i18n/zh'
import { zh as feedback } from '@/features/feedback/i18n/zh'
import { zh as email } from '@/features/email/i18n/zh'

export const zh: Dict = {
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
}
