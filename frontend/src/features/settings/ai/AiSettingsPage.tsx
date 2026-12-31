import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useFormatters } from '../../../shared/i18n'
import { BackLink } from '../../../app/RouteLinks'
import '../settings.css'
import '../../../shared/ui/switch.css'
import { ApiError } from '../../../shared/api/apiFetch'
import { apiErrorText } from '../../../shared/api/errorText'
import { useOnlineStatus } from '../../../shared/offline/useOnlineStatus'
import {
  aiSettingsQuery,
  aiUsageQuery,
  removeProvider,
  saveProvider,
  setActiveProvider,
  setWebSearchEnabled,
  type AiSettings,
  type Provider,
  type ProviderState,
} from './api'
import { ConfirmDialog } from '../../trips/ConfirmDialog'
import './ai-settings.css'

type T = TFunction<'settings'>

function errorMessage(error: unknown, t: T): string {
  if (error instanceof ApiError && error.code === 'AI_KEY_HOST_CHANGED') return t('ai.hostChanged')
  if (error instanceof ApiError && error.message) return apiErrorText(error)
  return t('ai.unreachable')
}

/** True when both are URLs with different scheme, host or port. The server decides; this only asks early. */
function hasOtherOrigin(entered: string, saved: string): boolean {
  try {
    return new URL(entered.trim()).origin !== new URL(saved).origin
  } catch {
    return false
  }
}

export function AiSettingsPage() {
  const { t } = useTranslation('settings')
  const { data, isPending, isError } = useQuery(aiSettingsQuery)
  const online = useOnlineStatus()
  if (!online && data === undefined) {
    return (
      <section className="ai-settings">
        <BackLink to="/settings" />
        <h1 className="ai-settings__title">{t('ai.title')}</h1>
        <p role="status" className="ai-settings__notice">
          {t('ai.needsConnection')}
        </p>
      </section>
    )
  }
  if (isPending) {
    return (
      <section className="ai-settings" aria-busy="true">
        <BackLink to="/settings" />
        <h1 className="ai-settings__title">{t('ai.title')}</h1>
        <p role="status" className="ai-settings__notice">
          {t('ai.loading')}
        </p>
      </section>
    )
  }
  if (isError) {
    return (
      <section className="ai-settings">
        <BackLink to="/settings" />
        <h1 className="ai-settings__title">{t('ai.title')}</h1>
        <p role="alert" className="ai-settings__notice">
          {t('ai.loadError')}
        </p>
      </section>
    )
  }
  return <AiSettingsView settings={data} />
}

function AiSettingsView({ settings }: { settings: AiSettings }) {
  const { t } = useTranslation('settings')
  const client = useQueryClient()
  const active = useMutation({
    mutationFn: (provider: Provider | null) => setActiveProvider(provider),
    onSuccess: (updated) => {
      client.setQueryData(aiSettingsQuery.queryKey, updated)
      setAnnouncement(
        updated.active_provider
          ? t('ai.nowUsing', { provider: t(`ai.providers.${updated.active_provider}`) })
          : t('ai.turnedOff'),
      )
    },
    onMutate: () => setAnnouncement(''),
  })
  const [announcement, setAnnouncement] = useState('')
  const online = useOnlineStatus()

  return (
    <section className="ai-settings">
      <BackLink to="/settings" />
      <h1 className="ai-settings__title">{t('ai.title')}</h1>
      {!online && (
        <p role="status" className="ai-settings__notice">
          {t('ai.offline')}
        </p>
      )}
      <p className="ai-settings__text">
        {t('ai.intro')}
      </p>

      {settings.providers.map((p) => (
        <ProviderCard
          key={p.provider}
          state={p}
          isActive={settings.active_provider === p.provider}
          onUse={() => active.mutate(p.provider)}
          busy={active.isPending || !online}
        />
      ))}

      {settings.active_provider !== null && (
        <button
          type="button"
          className="ai-settings__button ai-settings__button--quiet"
          disabled={active.isPending || !online}
          onClick={() => active.mutate(null)}
        >
          {t('ai.turnOff')}
        </button>
      )}
      <p role="status" className="ai-settings__status">
        {announcement}
      </p>
      {active.isError && (
        <p role="alert" className="ai-settings__notice">
          {errorMessage(active.error, t)}
        </p>
      )}

      <WebSearchSection settings={settings} />

      <UsageSection />
    </section>
  )
}

/** Switch for web search in the chat: optimistic while saving, the stored value comes back when saving fails. */
function WebSearchSection({ settings }: { settings: AiSettings }) {
  const { t } = useTranslation('settings')
  const client = useQueryClient()
  const online = useOnlineStatus()
  const save = useMutation({
    mutationFn: (enabled: boolean) => setWebSearchEnabled(enabled),
    onSuccess: (updated) => client.setQueryData(aiSettingsQuery.queryKey, updated),
  })
  const supported = settings.web_search_supported
  const checked = save.isPending ? save.variables : settings.web_search_enabled
  return (
    <section className="ai-settings__card" aria-labelledby="ai-websearch-title">
      <h2 id="ai-websearch-title" className="ai-settings__heading">
        {t('ai.webSearch.title')}
      </h2>
      <label className="settings__row settings__switch-row ai-settings__switch-row">
        <span>{t('ai.webSearch.toggle')}</span>
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={checked}
          disabled={!supported || !online}
          aria-busy={save.isPending}
          aria-describedby={online ? 'ai-websearch-note' : 'ai-websearch-note ai-websearch-offline'}
          onChange={(e) => {
            if (!save.isPending) save.mutate(e.target.checked)
          }}
        />
      </label>
      <p id="ai-websearch-note" className="ai-settings__text">
        {supported
          ? t('ai.webSearch.cost')
          : settings.active_provider === null
            ? t('ai.webSearch.noProvider')
            : t('ai.webSearch.unsupported')}
      </p>
      {supported && !checked && <p className="ai-settings__text">{t('ai.webSearch.off')}</p>}
      {!online && (
        <p id="ai-websearch-offline" className="ai-settings__text">
          {t('ai.offline')}
        </p>
      )}
      {save.isError && (
        <p role="alert" className="ai-settings__notice">
          {errorMessage(save.error, t)}
        </p>
      )}
    </section>
  )
}

function ProviderCard({
  state,
  isActive,
  onUse,
  busy,
}: {
  state: ProviderState
  isActive: boolean
  onUse: () => void
  busy: boolean
}) {
  const { t } = useTranslation('settings')
  const client = useQueryClient()
  const { provider } = state
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(state.base_url ?? '')
  const [model, setModel] = useState(state.model ?? state.default_model ?? '')
  const [formError, setFormError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const id = `ai-${provider}`
  const online = useOnlineStatus()

  function applyState(next: ProviderState) {
    client.setQueryData<AiSettings>(aiSettingsQuery.queryKey, (old) =>
      old && { ...old, providers: old.providers.map((p) => (p.provider === next.provider ? next : p)) },
    )
  }

  const keepingKey = !apiKey.trim() && !!state.hint
  // The saved key only goes to the server address it was saved for.
  const needsKeyAgain = !!state.hint && !!state.base_url && hasOtherOrigin(baseUrl, state.base_url)

  const save = useMutation({
    mutationFn: () =>
      saveProvider(provider, {
        ...(apiKey.trim() && { api_key: apiKey.trim() }),
        ...(baseUrl.trim() && { base_url: baseUrl.trim() }),
        ...(model.trim() && { model: model.trim() }),
      }),
    onMutate: () => {
      setFormError(null)
      setNotice('')
    },
    onSuccess: (next) => {
      setApiKey('')
      setNotice(keepingKey ? t('ai.settingsSaved') : t('ai.keySaved'))
      applyState(next)
    },
    onError: (error) => setFormError(errorMessage(error, t)),
  })

  const remove = useMutation({
    mutationFn: () => removeProvider(provider),
    onMutate: () => {
      setFormError(null)
      setNotice('')
    },
    onSuccess: () => {
      setApiKey('')
      setBaseUrl('')
      setModel(state.default_model ?? '')
      setNotice(t('ai.keyRemoved'))
      void client.invalidateQueries({ queryKey: aiSettingsQuery.queryKey })
    },
    onError: (error) => setFormError(errorMessage(error, t)),
  })

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!apiKey.trim() && (!state.hint || needsKeyAgain)) {
      setFormError(t(needsKeyAgain ? 'ai.hostChanged' : 'ai.enterKey'))
      return
    }
    setFormError(null)
    save.mutate()
  }

  return (
    <form className="ai-settings__card" onSubmit={onSubmit} role="group" aria-labelledby={`${id}-name`}>
      <div className="ai-settings__head">
        <h2 id={`${id}-name`} className="ai-settings__heading">
          {t(`ai.providers.${provider}`)}
        </h2>
        <span className={`ai-settings__chip ai-settings__chip--${state.status}`}>
          {t(`ai.status.${state.status}`)}
        </span>
        {isActive && <span className="ai-settings__chip ai-settings__chip--active">{t('ai.active')}</span>}
      </div>

      {state.status === 'invalid' && (
        <p className="ai-settings__text">{t('ai.invalidKey')}</p>
      )}
      {state.hint && (
        <p className="ai-settings__text">
          {t('ai.savedKey')} <span className="ai-settings__hint">{state.hint}</span>
        </p>
      )}

      {provider === 'openai_compatible' && (
        <>
          <label className="ai-settings__label" htmlFor={`${id}-url`}>
            {t('ai.baseUrl')}
          </label>
          <input
            id={`${id}-url`}
            className="ai-settings__input"
            type="url"
            inputMode="url"
            autoComplete="off"
            placeholder="https://api.example.com/v1"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </>
      )}

      <label className="ai-settings__label" htmlFor={`${id}-model`}>
        {t('ai.model')}
      </label>
      <input
        id={`${id}-model`}
        className="ai-settings__input"
        type="text"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={model}
        onChange={(e) => setModel(e.target.value)}
      />

      <label className="ai-settings__label" htmlFor={`${id}-key`}>
        {t('ai.apiKey')}
      </label>
      <input
        id={`${id}-key`}
        className="ai-settings__input"
        type="password"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        placeholder={state.hint && !needsKeyAgain ? t('ai.keepKey') : ''}
        aria-required={needsKeyAgain || undefined}
        aria-describedby={needsKeyAgain ? `${id}-key-hint` : undefined}
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
      />
      {needsKeyAgain && (
        <p id={`${id}-key-hint`} className="ai-settings__text">
          {t('ai.hostChanged')}
        </p>
      )}

      <div className="ai-settings__actions">
        <button type="submit" className="ai-settings__button" disabled={save.isPending || !online}>
          {save.isPending ? t('ai.checking') : t('ai.saveAndCheck')}
        </button>
        {state.status === 'valid' && !isActive && (
          <button
            type="button"
            className="ai-settings__button ai-settings__button--quiet"
            disabled={busy}
            onClick={onUse}
          >
            {t('ai.useProvider')}
          </button>
        )}
        {state.status !== 'not_set' && (
          <button
            type="button"
            className="ai-settings__button ai-settings__button--danger"
            disabled={remove.isPending || !online}
            onClick={() => setConfirmRemove(true)}
          >
            {t('ai.removeKey')}
          </button>
        )}
      </div>

      <p role="status" className="ai-settings__status">
        {notice}
      </p>

      {formError && (
        <p role="alert" className="ai-settings__notice">
          {formError}
        </p>
      )}

      {confirmRemove && (
        <ConfirmDialog
          title={t('ai.removeKeyTitle')}
          message={t('ai.removeKeyMessage')}
          confirmLabel={t('ai.removeKey')}
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => {
            setConfirmRemove(false)
            remove.mutate()
          }}
        />
      )}
    </form>
  )
}

function UsageSection() {
  const { t } = useTranslation('settings')
  const { formatNumber } = useFormatters()
  const { data, isError } = useQuery(aiUsageQuery)
  const showSearches = (data?.totals.web_searches ?? 0) > 0
  const columns = [
    ['calls', 'calls'],
    ['input', 'input_tokens'],
    ['output', 'output_tokens'],
  ] as const
  const usageRows = (
    group: string,
    name: string,
    counts: { calls: number; input_tokens: number; output_tokens: number; web_searches?: number },
  ) => (
    <>
      <tr>
        <th id={`ai-usage-${group}`} className="ai-settings__group" scope="rowgroup" colSpan={columns.length}>
          {name}
          {showSearches && (
            <span className="ai-settings__searches">
              {t('ai.webSearches', { value: formatNumber(counts.web_searches ?? 0) })}
            </span>
          )}
        </th>
      </tr>
      <tr>
        {columns.map(([key, field]) => (
          <td key={key} headers={`ai-usage-${group} ai-usage-${key}`}>
            {formatNumber(counts[field])}
          </td>
        ))}
      </tr>
    </>
  )
  return (
    <section className="ai-settings__card" aria-labelledby="ai-usage-title">
      <h2 id="ai-usage-title" className="ai-settings__heading">
        {t('ai.usageTitle')}
      </h2>
      {isError ? (
        <p role="alert" className="ai-settings__notice">
          {t('ai.usageError')}
        </p>
      ) : !data ? null : data.totals.calls === 0 ? (
        <p className="ai-settings__text">{t('ai.noUsage')}</p>
      ) : (
        // Each feature is a row group: its name spans the table, the numbers sit below, so it fits narrow phones.
        <table className="ai-settings__table">
          <thead>
            <tr>
              {columns.map(([key]) => (
                <th key={key} id={`ai-usage-${key}`} scope="col">
                  {t(`ai.${key}`)}
                </th>
              ))}
            </tr>
          </thead>
          {data.by_feature.map((f) => (
            <tbody key={f.feature}>{usageRows(f.feature, t(`ai.features.${f.feature}`), f)}</tbody>
          ))}
          <tfoot>{usageRows('total', t('ai.total'), data.totals)}</tfoot>
        </table>
      )}
      <p className="ai-settings__text">{t('ai.tokensNote')}</p>
    </section>
  )
}
