import type { Widen } from '@/features/i18n/widen'

export const en = {
  email: {
    verify: {
      subject: 'Verify your email',
      heading: 'Confirm your email',
      body: 'Click the button below to verify your email address.',
      button: 'Verify email',
    },
    reset: {
      subject: 'Reset your password',
      heading: 'Reset your password',
      body: 'Click the button below to choose a new password.',
      button: 'Reset password',
    },
    proActivated: {
      subject: 'You\'re on Pro 🎉',
      heading: 'Welcome to Pro',
      body: 'Your {app} Pro access is now active. Head back to your workspace to start using it.',
      button: 'Open app',
    },
  },
} as const

export type Dict = Widen<typeof en>
