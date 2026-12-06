import type { Widen } from '@/features/i18n/widen'

export const en = {
  changelog: {
    title: 'Changelog',
    subtitle: 'Product updates and improvements.',
  },
  waitlist: {
    title: 'Join the waitlist',
    subtitle: 'We\'ll let you know the moment we launch.',
    emailLabel: 'Email',
    submit: 'Join',
    added: 'You\'re on the list — thanks!',
    already: 'You\'re already on the list.',
    invalidEmail: 'Please enter a valid email address.',
    captcha: 'Verification failed. Please try again.',
    rateLimited: 'Too many attempts — please try again in a few minutes.',
    comingSoonTitle: 'Coming soon',
    comingSoonBody: 'We\'re putting on the finishing touches. Leave your email and we\'ll tell you the moment it\'s live.',
  },
  legal: {
    termsTitle: 'Terms of Service',
    privacyTitle: 'Privacy Policy',
    placeholder: 'This is a placeholder page shipped with the {app} template. Replace it with your own legal content before you launch.',
  },
} as const

export type Dict = Widen<typeof en>
