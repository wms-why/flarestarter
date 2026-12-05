import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { getOptionalUser } from '@/features/auth/middleware'
import { useTranslation } from '@/features/i18n/provider'
import { routeLocaleContext, seoCopy } from '@/features/i18n/core/pages'
import { LegalPage } from '@/components/marketing/legal-page'

const rootRoute = getRouteApi('__root__')

export const Route = createFileRoute('/{-$locale}/terms')({
  staticData: { copy: ['misc'] },
  // Placeholder content — keep it out of search until you write real terms.
  head: ({ match }) => {
    const { core } = routeLocaleContext(match)
    const { title, description } = seoCopy(core, 'terms')
    return {
      meta: [
        { title },
        { name: 'description', content: description },
        { name: 'robots', content: 'noindex' },
      ],
    }
  },
  loader: async () => ({ loggedIn: !!(await getOptionalUser()) }),
  component: Terms,
})

function Terms() {
  const { loggedIn } = Route.useLoaderData()
  const { theme } = rootRoute.useLoaderData()
  const { t } = useTranslation()
  return <LegalPage theme={theme} loggedIn={loggedIn} title={t('legal.termsTitle')} />
}
