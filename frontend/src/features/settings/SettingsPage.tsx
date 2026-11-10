import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { meQuery, type SessionUser } from '../auth/api'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { InboxAddressCard } from '../bookings/import/InboxAddressCard'
import { rememberSettings, settingsQuery, updateSettings, type SettingsPatch, type UserSettings } from './api'
import { applyTheme, type Theme } from './theme'
import './settings.css'

const THEMES: { value: Theme; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

export function SettingsPage() {
  const { data, isPending, isError } = useQuery(settingsQuery)
  if (isPending) return <section className="settings" aria-busy="true" />
  if (isError) {
    return (
      <section className="settings">
        <h1 className="settings__title">Settings</h1>
        <p role="alert" className="settings__notice">
          Could not load your settings.
        </p>
      </section>
    )
  }
  return <SettingsForm user={data} />
}

function SettingsForm({ user }: { user: UserSettings }) {
  const client = useQueryClient()
  const [name, setName] = useState(user.display_name ?? '')
  const [currency, setCurrency] = useState(user.home_currency)
  const [saved, setSaved] = useState(false)
  const online = useOnlineStatus()

  const save = useMutation({
    mutationFn: (patch: SettingsPatch) => updateSettings(patch),
    onMutate: () => setSaved(false),
    onSuccess: (updated) => {
      client.setQueryData(settingsQuery.queryKey, updated)
      void rememberSettings(updated)
      client.setQueryData<SessionUser>(meQuery.queryKey, (me) => me && { ...me, theme: updated.theme })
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

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!online) return
    save.mutate({ display_name: name.trim(), home_currency: currency.trim().toUpperCase() })
  }

  return (
    <section className="settings">
      <h1 className="settings__title">Settings</h1>

      {!online && (
        <p role="status" className="settings__text">
          You&apos;re offline. Settings can be changed again when you&apos;re back online.
        </p>
      )}

      <form className="settings__card" onSubmit={onSubmit}>
        <h2 className="settings__heading">Profile</h2>
        <p className="settings__text">{user.email}</p>
        <label className="settings__label" htmlFor="settings-name">
          Name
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
          Home currency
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
        <button type="submit" className="settings__button" disabled={save.isPending || !online}>
          Save
        </button>
        {saved && (
          <p role="status" className="settings__text">
            Saved
          </p>
        )}
      </form>

      <div className="settings__card">
        <h2 className="settings__heading">Appearance</h2>
        <label className="settings__label" htmlFor="settings-language">
          Language
        </label>
        <select
          id="settings-language"
          className="settings__input"
          value={user.locale}
          disabled={!online}
          onChange={(e) => save.mutate({ locale: e.target.value as 'de' | 'en' })}
        >
          <option value="en">English</option>
          <option value="de">Deutsch</option>
        </select>
        <fieldset className="settings__segments">
          <legend className="settings__label">Theme</legend>
          {THEMES.map((t) => (
            <label key={t.value} className="settings__segment">
              <input
                type="radio"
                name="theme"
                className="settings__radio"
                value={t.value}
                checked={theme === t.value}
                disabled={!online}
                onChange={() => chooseTheme(t.value)}
              />
              <span className="settings__segment-label">{t.label}</span>
            </label>
          ))}
        </fieldset>
      </div>

      <div className="settings__card">
        <h2 className="settings__heading">Assistant</h2>
        <Link to="/settings/ai" className="settings__row">
          <span>AI settings</span>
        </Link>
        <Link to="/documents" className="settings__row">
          <span>Documents</span>
        </Link>
      </div>

      <InboxAddressCard />

      {save.isError && (
        <p role="alert" className="settings__notice">
          Could not save your changes. Check the values and try again.
        </p>
      )}
    </section>
  )
}
