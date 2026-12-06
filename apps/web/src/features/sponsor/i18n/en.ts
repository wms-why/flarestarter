import type { Widen } from '@/features/i18n/widen'

export const en = {
  sponsor: {
    kicker: '// support the project',
    title: 'Sponsor {app}',
    titleHl: '{app}',
    subtitle: '{app} is open source under Apache 2.0. Sponsorships fund maintenance, new Cloudflare modules, and support — and put your avatar on the sponsor wall. Early sponsors also get an exclusive perk when Pro launches.',
    monthly: 'Monthly',
    once: 'One-time',
    perMo: '/mo',
    popular: 'Recommended',
    customLabel: 'Custom',
    customHint: 'Enter any amount',
    tiers: {
      supporter: {
        name: 'Supporter',
        perks: ['Your avatar on the sponsor wall (Supporters tier)', 'Monthly /mo badge on your avatar'],
      },
      backer: {
        name: 'Backer',
        perks: ['Everything in Supporter', 'Backers-tier placement on the wall'],
      },
      sponsor: {
        name: 'Sponsor',
        perks: ['Everything in Backer', 'Gold top billing on the wall'],
      },
      coffee: {
        name: 'Coffee',
        perks: ['Your avatar on the sponsor wall', 'Supporters-tier placement'],
      },
      believer: {
        name: 'Believer',
        perks: ['Everything in Coffee', 'Backers-tier placement on the wall'],
      },
      patron: {
        name: 'Patron',
        perks: ['Everything in Believer', 'Gold top billing on the wall'],
      },
    },
    formTitle: 'Complete your sponsorship',
    githubLabel: 'GitHub username',
    githubOptional: 'optional',
    githubPlaceholder: 'your-handle',
    githubNote: 'Use your own GitHub username — your avatar + handle appear on the sponsor wall instantly. Leave blank to sponsor anonymously (not shown on the wall).',
    autoRenewNote: 'Renews monthly until canceled — manage anytime via the Stripe portal',
    nonRefundNote: 'Sponsorships are voluntary support and are non-refundable',
    earlyPerkNote: 'Early sponsors get an exclusive perk when Pro launches',
    messageLabel: 'Public message',
    messageOptional: 'optional',
    messagePlaceholder: '{app} shipped our SaaS in a weekend',
    messageNote: 'Shown as a quote on the sponsor wall, next to your name.',
    sponsorBtn: 'Sponsor',
    secure: 'Secure checkout via Stripe · cancel anytime',
    payWithCard: 'Card',
    payWithWechat: 'WeChat Pay',
    wechatNote: 'The WeChat app shows the converted CNY amount',
    notConfigured: 'Sponsorship is not configured on this instance.',
    successTitle: 'Thank you for your support',
    successBody: 'Your sponsorship came through. It means a lot.',
    manageLink: 'Manage or cancel your sponsorship',
    wallTitle: 'Our sponsors',
    wallSub: 'Sponsors who share a GitHub handle appear on the wall in real time, linking to that GitHub profile. Tiers reflect cumulative support — it adds up.',
    wallEmpty: 'Be the first to sponsor this project.',
    tierGold: 'Gold sponsors',
    tierBackers: 'Backers',
    tierSupporters: 'Supporters',
    notesTitle: 'Notes from sponsors',
  },
} as const

export type Dict = Widen<typeof en>
