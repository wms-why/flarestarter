import type { Widen } from '@/features/i18n/widen'

export const en = {
  app: {
    account: 'Account',
    dangerZone: 'Danger zone',
    loggedInAs: 'Logged in as {email}',
    passwordChanged: 'Password changed successfully.',
    welcomeSub: 'Here\'s your {app} workspace.',
    quickActions: 'Quick actions',
    openAccount: 'Account settings',
    openAccountSub: 'Profile, password, danger zone',
    openPro: 'Pro demo',
    openProSub: 'A peek at what Pro unlocks',
  },
  storage: {
    avatar: 'Avatar',
    changeAvatar: 'Change avatar',
    uploading: 'Uploading…',
    avatarHint: 'PNG, JPEG, WebP or GIF. Up to {mb} MB.',
    empty: 'That file is empty.',
    type: 'Unsupported image type.',
    size: 'Image is too large.',
    noFile: 'No file selected.',
    failed: 'Upload failed — please try again.',
  },
} as const

export type Dict = Widen<typeof en>
