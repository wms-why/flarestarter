import { routeLocaleContext, seoCopy } from '@/features/i18n/core/pages'
import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { localeHead } from '@/features/seo/seo'
import { getOrigin } from '@/features/seo/seo.fns'
import { getOptionalUser, getTurnstileSiteKey } from '@/features/auth/middleware'
import { SiteNav } from '@/components/marketing/site-nav'
import { Footer } from '@/components/marketing/footer'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { useTranslation } from '@/features/i18n/provider'
import { WaitlistForm } from '@/features/waitlist/components/waitlist-form'

const rootRoute = getRouteApi('__root__')

export const Route = createFileRoute('/{-$locale}/waitlist')({
  staticData: { copy: ['misc', 'auth'] },
  loader: async () => {
    const [origin, user, turnstileSiteKey] = await Promise.all([
      getOrigin(),
      getOptionalUser(),
      getTurnstileSiteKey(),
    ])
    return { origin, loggedIn: !!user, turnstileSiteKey }
  },
  head: ({ loaderData, match }) => {
    const origin = loaderData?.origin ?? ''
    const { locale, core } = routeLocaleContext(match)
    const seo = seoCopy(core, 'waitlist')
    const { meta, links } = localeHead({
      origin,
      locale,
      path: '/waitlist',
      ...seo,
    })
    return { meta, links }
  },
  component: WaitlistPage,
})

function WaitlistPage() {
  const { loggedIn, turnstileSiteKey } = Route.useLoaderData()
  const { theme } = rootRoute.useLoaderData()
  const { t } = useTranslation()
  return (
    <div className="min-h-screen bg-background text-foreground">
      <SiteNav theme={theme} loggedIn={loggedIn} />
      <main className="mx-auto flex max-w-md flex-col px-4 py-20">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl">{t('waitlist.title')}</CardTitle>
            <CardDescription>{t('waitlist.subtitle')}</CardDescription>
          </CardHeader>
          <CardContent>
            <WaitlistForm turnstileSiteKey={turnstileSiteKey} source="waitlist" />
          </CardContent>
        </Card>
      </main>
      <Footer theme={theme} />
    </div>
  )
}
