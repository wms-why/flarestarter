import type { Widen } from '@/features/i18n/widen'

export const en = {
  marketing: {
    heroTitle: 'Clone it. Ship on Cloudflare by <hl>tonight</hl>.',
    heroSubtitle: 'A Cloudflare-native SaaS starter. Auth, billing and an admin console — all wired up and production-ready out of the box.',
    gitClone: 'git clone',
    builtOn: '// built on',
    featuresKicker: '// why edge-native',
    feature1Title: 'Runs on Workers',
    feature1Body: 'Every route executes on Cloudflare Workers — deployed to the edge with near-zero cold starts.',
    feature1Metric: 'edge',
    feature2Title: 'Data layer included',
    feature2Body: 'D1 for your database and KV for sessions and cache — provisioned and bound out of the box.',
    feature2Metric: 'D1 · KV',
    feature3Title: 'Yours to own',
    feature3Body: 'Apache 2.0 licensed. One command scaffolds the whole stack onto your own Cloudflare account.',
    feature3Metric: '1 command',
    ctaTitle: 'Ready to ship on Cloudflare?',
    ctaBody: 'Clone the repo and deploy to Workers in minutes — no infra to manage.',
    ctaButton: 'Get started',
  },
  features: {
    kicker: '// batteries included',
    f1Title: 'Authentication',
    f1Body: 'Email + social login, email verification, and sessions on D1 — via better-auth.',
    f2Title: 'Billing',
    f2Body: 'Stripe subscriptions and a one-time lifetime purchase, with idempotent webhooks.',
    f3Title: 'Admin console',
    f3Body: 'Roles, ban, impersonation, and a dashboard built on real data.',
    f4Title: 'Storage',
    f4Body: 'Cloudflare R2 with validated uploads and a private serving route.',
    f5Title: 'Email',
    f5Body: 'Flowmails with string templates; degrades to the console locally.',
    f6Title: 'i18n',
    f6Body: 'Path-based English/Chinese routing with per-locale SEO.',
    f7Title: 'SEO',
    f7Body: 'Sitemap, hreflang, canonical, OpenGraph and robots — per locale.',
    f8Title: 'Security',
    f8Body: 'Turnstile, security headers, CSP, rate limiting and fail-fast env validation.',
  },
  agent: {
    kicker: '// ai-agent friendly',
    title: 'Clone it, then build with your agent.',
    body: 'End-to-end TypeScript, vertical feature slices, real tests and in-app docs give your coding agent the context to extend the app safely. Ships with an AGENTS.md so it knows the conventions from the first prompt.',
  },
} as const

export type Dict = Widen<typeof en>
