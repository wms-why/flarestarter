# End-to-end visual sweeps (Playwright)

These drive a real Chromium against a running dev server to capture screenshots
and exercise client-only behaviour (drawers, theme toggle, toasts, sort/paginate
clicks) that the Vitest suite (`pnpm test`) cannot. They are **not** run by
`pnpm test` and are **not** required for the gate — they are an on-demand visual
check, useful on any machine where a browser can launch.

## Prerequisites

A machine where Chromium can actually run (the dev sandbox cannot — it lacks the
system libraries and root to install them). One-time browser download:

```bash
npx playwright install chromium
```

## Run

```bash
pnpm e2e
```

`playwright.config.ts` has a `webServer` that migrates + seeds the local D1 and
boots `pnpm dev` automatically, then tears it down. Screenshots are written to
`e2e/screenshots/` (git-ignored).

If a dev server is already running on :3000 it is reused.

## What `admin-users.spec.ts` covers

1. **Auth gate** (always runs): a signed-in account that is *not* in
   `ADMIN_EMAILS` gets a `404` on `/admin/users` — not a redirect to `/login`
   (`adminMiddleware` calls `notFound()` on purpose; a redirect would advertise
   that the URL exists).
2. **Admin sweep** (needs an admin): seeds its own admin account, then screenshots
   `/admin/users` in dark (default) and light, opens the detail Drawer from a row
   and closes it with `Esc`.

The spec never hardcodes an admin address — admin-ness comes from `ADMIN_EMAILS`,
which it reads out of `apps/web/.dev.vars` (the gate's single source of truth;
the DB `role` column is only a cache). That means:

```bash
# apps/web/.dev.vars — any address you don't mind the spec creating
ADMIN_EMAILS=you@example.com
```

With `ADMIN_EMAILS` empty (the template default) the sweep is **skipped** — every
visitor would 404 and there'd be nothing to look at — and the gate test still
runs. `E2E_ADMIN_EMAIL=you@example.com pnpm e2e` overrides the `.dev.vars` value
for one run. The password is `password12345`; if that account already exists
locally with another password, sign-in fails loudly with that hint.

Email verification is a dev shortcut: the spec marks the row verified straight in
the local D1 (`wrangler d1 execute --local`) instead of scraping the verification
link out of the dev-server console. The DB name comes from `wrangler.jsonc`, so a
fork that renames its database keeps working.

Two things the spec waits for on purpose, because both are silent no-ops when
they're wrong:

- **Hydration.** SSR HTML for the theme toggle looks identical before React
  attaches its handler; a click in that window does nothing. The light-mode
  toggle is retried until `<html>`'s class actually flips, and that click doubles
  as the "page is interactive" probe for the row click that follows.
- **The drawer slide-in.** `toBeVisible()` is true while the drawer is still
  off-screen-right, so the screenshot waits until it sits flush with the viewport.

Manual things still worth an eyeball when you run it: header-sort and pagination
clicks, the ban (reason + expiry calendar) / unban / copy-email / Stripe-link /
impersonate flows and their sonner toasts, and the Drawer direction (right on
desktop, bottom on mobile).

> Selectors are derived from source; if the UI labels change, update the
> `getByRole`/locator calls here.
