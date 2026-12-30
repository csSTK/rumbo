import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../../shared/api/apiFetch'

export type Provider = 'anthropic' | 'openai_compatible' | 'gemini'
export type ProviderStatus = 'not_set' | 'valid' | 'invalid'
export type Feature =
  | 'draft'
  | 'repair'
  | 'feasibility_text'
  | 'extraction'
  | 'chat'
  | 'reflow'
  | 'hints'
  | 'import'
  | 'packing'

export interface ProviderState {
  provider: Provider
  status: ProviderStatus
  hint: string | null
  base_url: string | null
  model: string | null
  default_model: string | null
}

export interface AiSettings {
  active_provider: Provider | null
  providers: ProviderState[]
  web_search_enabled: boolean
  /** True when the active provider (and endpoint) can search the web. */
  web_search_supported: boolean
}

export interface ProviderInput {
  /** Omit to keep the saved key (only allowed when one is stored). */
  api_key?: string
  base_url?: string
  model?: string
}

export interface UsageTotals {
  calls: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  web_searches: number
}

export interface UsageSummary {
  days: number
  by_feature: ({ feature: Feature } & UsageTotals)[]
  totals: UsageTotals
}

export const aiSettingsQuery = queryOptions({
  queryKey: ['ai-settings'],
  queryFn: () => apiFetch<AiSettings>('/ai-settings'),
})

export const aiUsageQuery = queryOptions({
  queryKey: ['ai-settings', 'usage'],
  queryFn: () => apiFetch<UsageSummary>('/ai-settings/usage'),
})

export function saveProvider(provider: Provider, input: ProviderInput): Promise<ProviderState> {
  return apiFetch<ProviderState>(`/ai-settings/providers/${provider}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function removeProvider(provider: Provider): Promise<void> {
  return apiFetch<void>(`/ai-settings/providers/${provider}`, { method: 'DELETE' })
}

export function setActiveProvider(provider: Provider | null): Promise<AiSettings> {
  return apiFetch<AiSettings>('/ai-settings/active', {
    method: 'PUT',
    body: JSON.stringify({ provider }),
  })
}

export function setWebSearchEnabled(enabled: boolean): Promise<AiSettings> {
  return apiFetch<AiSettings>('/ai-settings/web-search', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  })
}
