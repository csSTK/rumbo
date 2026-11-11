import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { ApiError } from '../../../shared/api/apiFetch'
import { useOnlineStatus } from '../../../shared/offline/useOnlineStatus'
import {
  aiSettingsQuery,
  aiUsageQuery,
  removeProvider,
  saveProvider,
  setActiveProvider,
  type AiSettings,
  type Feature,
  type Provider,
  type ProviderState,
  type ProviderStatus,
} from './api'
import './ai-settings.css'

const PROVIDER_LABEL: Record<Provider, string> = {
  anthropic: 'Anthropic',
  openai_compatible: 'OpenAI-compatible',
  gemini: 'Google Gemini',
}

const STATUS_LABEL: Record<ProviderStatus, string> = {
  not_set: 'Not set',
  valid: 'Valid',
  invalid: 'Invalid',
}

const FEATURE_LABEL: Record<Feature, string> = {
  draft: 'Itinerary drafts',
  repair: 'Draft repairs',
  feasibility_text: 'Feasibility explanations',
  extraction: 'Email import',
  chat: 'Assistant chat',
}

const number = new Intl.NumberFormat('en-US')

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.message) return error.message
  return 'Could not reach the server. Try again.'
}

export function AiSettingsPage() {
  const { data, isPending, isError } = useQuery(aiSettingsQuery)
  const online = useOnlineStatus()
  if (!online && data === undefined) {
    return (
      <section className="ai-settings">
        <h1 className="ai-settings__title">AI settings</h1>
        <p role="status" className="ai-settings__notice">
          AI settings need a connection.
        </p>
      </section>
    )
  }
  if (isPending) {
    return (
      <section className="ai-settings" aria-busy="true">
        <h1 className="ai-settings__title">AI settings</h1>
        <p role="status" className="ai-settings__notice">
          Loading AI settings…
        </p>
      </section>
    )
  }
  if (isError) {
    return (
      <section className="ai-settings">
        <h1 className="ai-settings__title">AI settings</h1>
        <p role="alert" className="ai-settings__notice">
          Could not load your AI settings.
        </p>
      </section>
    )
  }
  return <AiSettingsView settings={data} />
}

function AiSettingsView({ settings }: { settings: AiSettings }) {
  const client = useQueryClient()
  const active = useMutation({
    mutationFn: (provider: Provider | null) => setActiveProvider(provider),
    onSuccess: (updated) => {
      client.setQueryData(aiSettingsQuery.queryKey, updated)
      setAnnouncement(
        updated.active_provider ? `Now using ${PROVIDER_LABEL[updated.active_provider]}` : 'AI turned off',
      )
    },
    onMutate: () => setAnnouncement(''),
  })
  const [announcement, setAnnouncement] = useState('')
  const online = useOnlineStatus()

  return (
    <section className="ai-settings">
      <h1 className="ai-settings__title">AI settings</h1>
      {!online && (
        <p role="status" className="ai-settings__notice">
          You&apos;re offline. AI settings can only be changed online.
        </p>
      )}
      <p className="ai-settings__text">
        Add your own API key to turn on AI features. Itinerary drafts need a strong model, so pick the best one
        your provider offers. Your key is stored encrypted and is never shown again.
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
          Turn AI off
        </button>
      )}
      <p role="status" className="ai-settings__status">
        {announcement}
      </p>
      {active.isError && (
        <p role="alert" className="ai-settings__notice">
          {errorMessage(active.error)}
        </p>
      )}

      <UsageSection />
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
  const client = useQueryClient()
  const { provider } = state
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(state.base_url ?? '')
  const [model, setModel] = useState(state.model ?? state.default_model ?? '')
  const [formError, setFormError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const id = `ai-${provider}`
  const online = useOnlineStatus()

  function applyState(next: ProviderState) {
    client.setQueryData<AiSettings>(aiSettingsQuery.queryKey, (old) =>
      old && { ...old, providers: old.providers.map((p) => (p.provider === next.provider ? next : p)) },
    )
  }

  const keepingKey = !apiKey.trim() && !!state.hint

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
      setNotice(keepingKey ? 'Settings saved and checked' : 'Key saved and checked')
      applyState(next)
    },
    onError: (error) => setFormError(errorMessage(error)),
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
      setNotice('Key removed')
      void client.invalidateQueries({ queryKey: aiSettingsQuery.queryKey })
    },
    onError: (error) => setFormError(errorMessage(error)),
  })

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!apiKey.trim() && !state.hint) {
      setFormError('Enter an API key.')
      return
    }
    setFormError(null)
    save.mutate()
  }

  return (
    <form className="ai-settings__card" onSubmit={onSubmit} role="group" aria-labelledby={`${id}-name`}>
      <div className="ai-settings__head">
        <h2 id={`${id}-name`} className="ai-settings__heading">
          {PROVIDER_LABEL[provider]}
        </h2>
        <span className={`ai-settings__chip ai-settings__chip--${state.status}`}>
          {STATUS_LABEL[state.status]}
        </span>
        {isActive && <span className="ai-settings__chip ai-settings__chip--active">Active</span>}
      </div>

      {state.status === 'invalid' && (
        <p className="ai-settings__text">The provider rejected this key. Enter a new one to keep using it.</p>
      )}
      {state.hint && (
        <p className="ai-settings__text">
          Saved key <span className="ai-settings__hint">{state.hint}</span>
        </p>
      )}

      {provider === 'openai_compatible' && (
        <>
          <label className="ai-settings__label" htmlFor={`${id}-url`}>
            Base URL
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
        Model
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
        API key
      </label>
      <input
        id={`${id}-key`}
        className="ai-settings__input"
        type="password"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        placeholder={state.hint ? 'Leave empty to keep the saved key' : ''}
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
      />

      <div className="ai-settings__actions">
        <button type="submit" className="ai-settings__button" disabled={save.isPending || !online}>
          {save.isPending ? 'Checking…' : 'Save and check'}
        </button>
        {state.status === 'valid' && !isActive && (
          <button
            type="button"
            className="ai-settings__button ai-settings__button--quiet"
            disabled={busy}
            onClick={onUse}
          >
            Use this provider
          </button>
        )}
        {state.status !== 'not_set' && (
          <button
            type="button"
            className="ai-settings__button ai-settings__button--danger"
            disabled={remove.isPending || !online}
            onClick={() => remove.mutate()}
          >
            Remove key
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
    </form>
  )
}

function UsageSection() {
  const { data, isError } = useQuery(aiUsageQuery)
  return (
    <section className="ai-settings__card" aria-labelledby="ai-usage-title">
      <h2 id="ai-usage-title" className="ai-settings__heading">
        Usage, last 30 days
      </h2>
      {isError ? (
        <p role="alert" className="ai-settings__notice">
          Could not load usage. Try again later.
        </p>
      ) : !data ? null : data.totals.calls === 0 ? (
        <p className="ai-settings__text">No AI usage yet.</p>
      ) : (
        <table className="ai-settings__table">
          <thead>
            <tr>
              <th scope="col">Feature</th>
              <th scope="col">Calls</th>
              <th scope="col">Input</th>
              <th scope="col">Output</th>
            </tr>
          </thead>
          <tbody>
            {data.by_feature.map((f) => (
              <tr key={f.feature}>
                <th scope="row">{FEATURE_LABEL[f.feature]}</th>
                <td>{number.format(f.calls)}</td>
                <td>{number.format(f.input_tokens)}</td>
                <td>{number.format(f.output_tokens)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              <td>{number.format(data.totals.calls)}</td>
              <td>{number.format(data.totals.input_tokens)}</td>
              <td>{number.format(data.totals.output_tokens)}</td>
            </tr>
          </tfoot>
        </table>
      )}
      <p className="ai-settings__text">Tokens are counted per request to your provider.</p>
    </section>
  )
}
