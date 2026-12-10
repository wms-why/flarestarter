import { createFileRoute } from '@tanstack/react-router'

/**
 * Stripe webhook receiver.
 *
 * Configure in the Stripe dashboard as `https://<your-host>/api/webhooks/stripe`.
 * Signature lives in the `stripe-signature` header and covers the raw body.
 */
import { createWebhookHandler } from '@/features/billing/webhook-handler.server'

const handler = createWebhookHandler('stripe')

export const Route = createFileRoute('/api/webhooks/stripe')({
  server: { handlers: { POST: handler } },
})
