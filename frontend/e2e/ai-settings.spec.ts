import { expect, test } from './fixtures/api'

const providers = [
  { provider: 'anthropic', status: 'not_set', hint: null, base_url: null, model: null, default_model: 'claude-opus-5-5' },
  { provider: 'openai_compatible', status: 'not_set', hint: null, base_url: null, model: null, default_model: null },
  { provider: 'gemini', status: 'not_set', hint: null, base_url: null, model: null, default_model: null },
]
const noUsage = {
  days: 30,
  by_feature: [],
  totals: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
}

test('ai settings: save a key, see only the hint, key field is cleared', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers, web_search_enabled: false, web_search_supported: false } })
  api.mock('GET', '/api/ai-settings/usage', { body: noUsage })
  api.mock('PUT', '/api/ai-settings/providers/anthropic', {
    body: { provider: 'anthropic', status: 'valid', hint: 'sk-ant-…a1b2', base_url: null, model: 'claude-opus-5-5' },
  })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/settings/ai')
  await expect(page.getByRole('heading', { level: 1, name: 'AI settings' })).toBeVisible()
  await expect(page.getByText(/strong model/i)).toBeVisible()

  const anthropic = page.getByRole('group', { name: 'Anthropic' })
  await expect(anthropic.getByLabel('Model')).toHaveValue('claude-opus-5-5')
  await anthropic.getByLabel('API key').fill('sk-ant-secret')
  const put = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/providers/anthropic'))
  await anthropic.getByRole('button', { name: 'Save and check' }).click()
  const request = await put
  expect(request.postDataJSON()).toMatchObject({ api_key: 'sk-ant-secret', model: 'claude-opus-5-5' })
  expect(request.headers()['x-csrf-token']).toBe('csrf-123')
  await expect(anthropic.getByText('sk-ant-…a1b2')).toBeVisible()
  await expect(anthropic.getByLabel('API key')).toHaveValue('')
  await expect(page.getByText('sk-ant-secret')).toHaveCount(0)
})

test('ai settings: a rejected key shows the server message', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers, web_search_enabled: false, web_search_supported: false } })
  api.mock('GET', '/api/ai-settings/usage', { body: noUsage })
  api.mock('PUT', '/api/ai-settings/providers/gemini', {
    status: 400,
    body: { code: 'key_rejected', message: 'The provider rejected this key.' },
  })
  await page.goto('/settings/ai')
  const gemini = page.getByRole('group', { name: 'Google Gemini' })
  await gemini.getByLabel('Model').fill('gemini-pro')
  await gemini.getByLabel('API key').fill('bad')
  await gemini.getByRole('button', { name: 'Save and check' }).click()
  await expect(gemini.getByRole('alert')).toHaveText('The provider rejected this key.')
})

test('ai settings: another server address asks for the key again', async ({ page, api }) => {
  api.signedIn()
  const saved = providers.map((p) =>
    p.provider === 'openai_compatible'
      ? { ...p, status: 'valid', hint: 'sk-…a1b2', base_url: 'https://llm.example.com/v1', model: 'm' }
      : p,
  )
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers: saved, web_search_enabled: false, web_search_supported: false } })
  api.mock('GET', '/api/ai-settings/usage', { body: noUsage })
  await page.goto('/settings/ai')
  const card = page.getByRole('group', { name: 'OpenAI-compatible' })
  await card.getByLabel('Base URL').fill('https://other.example/v1')
  await expect(card.getByLabel('API key')).toHaveAttribute('aria-required', 'true')
  // no PUT is mocked: a request would fail the test
  await card.getByRole('button', { name: 'Save and check' }).click()
  await expect(card.getByRole('alert')).toHaveText('The server address changed. Enter your API key again.')
})

test('ai settings: turn on web search in chat', async ({ page, api }) => {
  api.signedIn()
  const settings = { active_provider: 'anthropic', providers, web_search_enabled: false, web_search_supported: true }
  api.mock('GET', '/api/ai-settings', { body: settings })
  api.mock('GET', '/api/ai-settings/usage', { body: noUsage })
  api.mock('PUT', '/api/ai-settings/web-search', { body: { ...settings, web_search_enabled: true } })
  await page.goto('/settings/ai')
  const toggle = page.getByRole('switch', { name: 'Use web search in chat' })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
})

test('ai settings: the back link at the top returns to settings', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers, web_search_enabled: false, web_search_supported: false } })
  api.mock('GET', '/api/ai-settings/usage', { body: noUsage })
  api.mock('GET', '/api/trips', { body: [] })
  await page.goto('/settings/ai')
  await expect(page.getByRole('heading', { level: 1, name: 'AI settings' })).toBeVisible()
  const back = page.getByRole('link', { name: 'Back', exact: true })
  await expect(back).toBeVisible()
  await back.click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByRole('heading', { level: 1, name: 'AI settings' })).toBeHidden()
})
