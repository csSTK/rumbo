import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useMemo, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { meQuery, rememberMe, type CurrentUser } from '../auth/api'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { COUNTRY_BASICS } from '../essentials/countryBasics'
import { updateSettings, type SettingsPatch } from './api'
import { InboxAddressCard } from '../bookings/import/InboxAddressCard'
import { BackLink } from '../../app/RouteLinks'
import { NotificationsCard } from './NotificationsCard'
import { ServerCard } from './ServerCard'
import { SignOutEverywhereCard } from './SignOutEverywhereCard'
import { LANGUAGES, isLanguage, resolveSystemLanguage } from '../../shared/i18n'
import { applyTheme, type Theme } from './theme'
import './settings.css'

const THEMES: Theme[] = ['system', 'light', 'dark']

/** Country options named in the UI language, sorted by name; codes come from the country basics table. */
function countryOptions(language: string): { code: string; name: string }[] {
  const names = new Intl.DisplayNames([language], { type: 'region' })
  return Object.keys(COUNTRY_BASICS)
    .filter((code) => code !== 'ZZ')
    .map((code) => ({ code, name: names.of(code) ?? code }))
    .sort((a, b) => a.name.localeCompare(b.name, language))
}

export function SettingsPage() {
  const { t } = useTranslation('settings')
  const { data, isPending, isError } = useQuery(meQuery)
  if (isPending) {
    return (
      <section className="settings" aria-busy="true">
        <BackLink to="/" placement="top" />
      </section>
    )
  }
  if (isError) {
    return (
      <section className="settings">
        <BackLink to="/" placement="top" />
        <h1 className="settings__title">{t('title')}</h1>
        <p role="alert" className="settings__notice">
          {t('loadError')}
        </p>
      </section>
    )
  }
  return <SettingsForm user={data} />
}

function SettingsForm({ user }: { user: CurrentUser }) {
  const { t, i18n } = useTranslation('settings')
  const client = useQueryClient()
  const navigate = useNavigate()
  const [name, setName] = useState(user.display_name ?? '')
  const [currency, setCurrency] = useState(user.home_currency)
  const [country, setCountry] = useState(user.home_country ?? '')
  const countries = useMemo(() => countryOptions(i18n.language), [i18n.language])
  const [saved, setSaved] = useState(false)
  const online = useOnlineStatus()

  const save = useMutation({
    mutationFn: (patch: SettingsPatch) => updateSettings(patch),
    onMutate: () => setSaved(false),
    onSuccess: (updated) => {
      client.setQueryData(meQuery.queryKey, updated)
      void rememberMe(updated)
      setSaved(true)
    },
  })

  // The server copy is the source of truth; the theme shown follows it unless a change is in flight.
  const pendingTheme = save.isPending ? save.variables.theme : undefined
  const theme = pendingTheme ?? user.theme

  function chooseTheme(next: Theme) {
    applyTheme(next)
    save.mutate({ theme: next }, { onError: () => applyTheme(user.theme) })
  }

  function chooseLanguage(value: string) {
    if (isLanguage(value)) save.mutate({ locale: value })
    else save.mutate({ locale_auto: true, locale: resolveSystemLanguage(navigator.languages ?? [navigator.language]) })
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!online) return
    const patch: SettingsPatch = { display_name: name.trim(), home_currency: currency.trim().toUpperCase() }
    if (country !== (user.home_country ?? '')) patch.home_country = country || null
    save.mutate(patch)
  }

  return (
    <section className="settings">
      <BackLink to="/" placement="top" />
      <h1 className="settings__title">{t('title')}</h1>

      {!online && (
        <p role="status" className="settings__text">
          {t('offline')}
        </p>
      )}

      <form className="settings__card" onSubmit={onSubmit}>
        <h2 className="settings__heading">{t('profile')}</h2>
        <p className="settings__text">{user.email}</p>
        <label className="settings__label" htmlFor="settings-name">
          {t('name')}
        </label>
        <input
          id="settings-name"
          className="settings__input"
          type="text"
          maxLength={100}
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <label className="settings__label" htmlFor="settings-currency">
          {t('homeCurrency')}
        </label>
        <input
          id="settings-currency"
          className="settings__input"
          type="text"
          maxLength={3}
          autoCapitalize="characters"
          autoComplete="off"
          value={currency}
          onChange={(e) => setCurrency(e.target.value)}
        />
        <label className="settings__label" htmlFor="settings-country">
          {t('homeCountry')}
        </label>
        <select
          id="settings-country"
          className="settings__input"
          value={country}
          disabled={!online}
          aria-describedby="settings-country-hint"
          onChange={(e) => setCountry(e.target.value)}
        >
          <option value="">{t('homeCountryNone')}</option>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>
              {c.name}
            </option>
          ))}
        </select>
        <p id="settings-country-hint" className="settings__text">
          {t('homeCountryHint')}
        </p>
        <button type="submit" className="settings__button" disabled={save.isPending || !online}>
          {t('save')}
        </button>
        {saved && (
          <p role="status" className="settings__text">
            {t('saved')}
          </p>
        )}
      </form>

      <div className="settings__card">
        <h2 className="settings__heading">{t('appearance')}</h2>
        <label className="settings__label" htmlFor="settings-language">
          {t('language')}
        </label>
        <select
          id="settings-language"
          className="settings__input"
          value={user.locale_auto ? 'system' : user.locale}
          disabled={!online}
          onChange={(e) => chooseLanguage(e.target.value)}
        >
          <option value="system">{t('languageSystem')}</option>
          {LANGUAGES.map((language) => (
            <option key={language} value={language} lang={language}>
              {t(`common:language.${language}`)}
            </option>
          ))}
        </select>
        <fieldset className="settings__segments">
          <legend className="settings__label">{t('theme')}</legend>
          {THEMES.map((value) => (
            <label key={value} className="settings__segment">
              <input
                type="radio"
                name="theme"
                className="settings__radio"
                value={value}
                checked={theme === value}
                disabled={!online}
                onChange={() => chooseTheme(value)}
              />
              <span className="settings__segment-label">{t(`themes.${value}`)}</span>
            </label>
          ))}
        </fieldset>
      </div>

      <div className="settings__card">
        <h2 className="settings__heading">{t('assistant')}</h2>
        <Link to="/settings/ai" className="settings__row">
          <span>{t('aiSettings')}</span>
        </Link>
        <Link to="/settings/calendar" className="settings__row">
          <span>{t('calendarSync:title')}</span>
        </Link>
        <Link to="/documents" className="settings__row">
          <span>{t('documents')}</span>
        </Link>
        <Link to="/templates" className="settings__row">
          <span>{t('myTemplates')}</span>
        </Link>
        <Link to="/visited" className="settings__row">
          <span>{t('visited:title')}</span>
        </Link>
      </div>

      <NotificationsCard />

      <SignOutEverywhereCard onSignedOut={() => void navigate({ to: '/login' })} />

      <ServerCard />

      <InboxAddressCard />

      {save.isError && (
        <p role="alert" className="settings__notice">
          {t('saveError')}
        </p>
      )}
    </section>
  )
}
