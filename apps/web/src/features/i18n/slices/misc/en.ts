import type { Widen } from '@/features/i18n/widen'

export const en = {
  changelog: {
    title: 'Changelog',
    subtitle: 'Product updates and improvements.',
  },
  legal: {
    termsTitle: 'Terms of Service',
    privacyTitle: 'Privacy Policy',
    placeholder: 'This is a placeholder page shipped with the {app} template. Replace it with your own legal content before you launch.',
  },
} as const

export type Dict = Widen<typeof en>
