import { act, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useTranslation } from 'react-i18next'
import { db } from '../offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import {
  CACHED_LANGUAGE_TIMEOUT_MS,
  createFormatters,
  i18n,
  restoreCachedLanguage,
  restoreCachedLanguageWithin,
  resolveLanguage,
  resolveSystemLanguage,
  setLanguage,
  useFormatters,
} from '.'

function Probe() {
  const { t } = useTranslation('common')
  const f = useFormatters()
  return (
    <div>
      <p>{t('style.city_trip')}</p>
      <p data-testid="date">{f.formatDate('2026-11-11')}</p>
      <p data-testid="money">{f.formatCurrency(1234.56, 'EUR')}</p>
    </div>
  )
}

afterEach(async () => {
  await setLanguage('en')
  await db.clearAll()
})

describe('resolveLanguage', () => {
  it('prefers the user setting, then the cached one, then the browser, then en', () => {
    expect(resolveLanguage({ user: 'de', cached: 'en', browser: ['en-US'] })).toBe('de')
    expect(resolveLanguage({ cached: 'de', browser: ['en-US'] })).toBe('de')
    expect(resolveLanguage({ browser: ['ja-JP', 'de-AT'] })).toBe('de')
    expect(resolveLanguage({ browser: ['fr-FR'] })).toBe('fr')
    expect(resolveLanguage({ browser: ['it-IT'] })).toBe('en')
    expect(resolveLanguage({})).toBe('en')
  })
})

describe('resolveSystemLanguage', () => {
  it('picks the first tag whose base language is supported', () => {
    expect(resolveSystemLanguage(['pt', 'fr-CA'], ['en', 'de', 'fr'])).toBe('fr')
    expect(resolveSystemLanguage(['es-MX'], ['en', 'de', 'es'])).toBe('es')
    expect(resolveSystemLanguage(['DE-at'])).toBe('de')
  })

  it('falls back to en when no tag is supported', () => {
    expect(resolveSystemLanguage(['it'], ['en', 'de', 'es', 'fr'])).toBe('en')
    expect(resolveSystemLanguage([])).toBe('en')
    expect(resolveSystemLanguage(['it', 'ja'])).toBe('en')
  })
})

describe('language switching', () => {
  it('updates rendered text and html lang without a reload', async () => {
    await renderWithI18n(<Probe />)
    expect(screen.getByText('City trip')).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('en')
    await act(() => setLanguage('de'))
    expect(screen.getByText('Städtereise')).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('de')
  })

  it('renders in German via the helper option', async () => {
    await renderWithI18n(<Probe />, { language: 'de' })
    expect(screen.getByText('Städtereise')).toBeInTheDocument()
  })

  it('waits for a slow language switch before rendering', async () => {
    const real = i18n.changeLanguage.bind(i18n)
    const spy = vi.spyOn(i18n, 'changeLanguage').mockImplementation(async (lng) => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return real(lng)
    })
    try {
      await renderWithI18n(<Probe />, { language: 'de' })
      expect(i18n.language).toBe('de')
      expect(screen.getByText('Städtereise')).toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
  })

  it('caches the language in Dexie and restores it', async () => {
    await setLanguage('de')
    expect(await db.getMeta('locale')).toBe('de')
    i18n.changeLanguage('en')
    await act(() => restoreCachedLanguage())
    expect(i18n.language).toBe('de')
  })

  it.each(['es', 'fr'] as const)('applies the cached %s before /auth/me and sets html lang', async (language) => {
    await db.setMeta('locale', language)
    await i18n.changeLanguage('en')
    document.documentElement.lang = 'en'
    await act(() => restoreCachedLanguage())
    expect(i18n.language).toBe(language)
    expect(document.documentElement.lang).toBe(language)
  })

  it('applies the cached language when the read settles in time', async () => {
    const spy = vi.spyOn(db, 'getMeta').mockResolvedValue('de')
    try {
      await restoreCachedLanguageWithin()
      expect(i18n.language).toBe('de')
    } finally {
      spy.mockRestore()
    }
  })

  it('resolves at the timeout when the cached read never settles', async () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(db, 'getMeta').mockReturnValue(new Promise(() => {}))
    try {
      let settled = false
      const restore = restoreCachedLanguageWithin().then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(CACHED_LANGUAGE_TIMEOUT_MS - 1)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await restore
      expect(settled).toBe(true)
    } finally {
      spy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('does not apply a cached language whose read settles after the timeout', async () => {
    vi.useFakeTimers()
    let resolveRead: (value: unknown) => void = () => {}
    const spy = vi.spyOn(db, 'getMeta').mockReturnValue(new Promise((resolve) => (resolveRead = resolve)))
    try {
      const restore = restoreCachedLanguageWithin()
      await vi.advanceTimersByTimeAsync(CACHED_LANGUAGE_TIMEOUT_MS)
      await restore
      resolveRead('de')
      await vi.advanceTimersByTimeAsync(0)
      expect(i18n.language).toBe('en')
    } finally {
      spy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('does not apply a cached language whose read settles after setLanguage ran', async () => {
    let resolveRead: (value: unknown) => void = () => {}
    const spy = vi.spyOn(db, 'getMeta').mockReturnValue(new Promise((resolve) => (resolveRead = resolve)))
    try {
      const restore = restoreCachedLanguage()
      await setLanguage('de')
      resolveRead('en')
      await restore
      expect(i18n.language).toBe('de')
    } finally {
      spy.mockRestore()
    }
  })

  it('renders the app in the browser language when the cached read hangs', async () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(db, 'getMeta').mockReturnValue(new Promise(() => {}))
    try {
      const restore = restoreCachedLanguageWithin()
      await vi.advanceTimersByTimeAsync(CACHED_LANGUAGE_TIMEOUT_MS)
      await restore
      // what main.tsx does after the restore: mount the app, which shows the default language
      const { unmount } = await renderWithI18n(<Probe />)
      expect(screen.getByText('City trip')).toBeInTheDocument()
      unmount()
    } finally {
      spy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('falls back to en for a key missing in de', async () => {
    i18n.addResourceBundle('en', 'probe', { only: 'English only' })
    await setLanguage('de')
    expect(i18n.t('probe:only')).toBe('English only')
    i18n.removeResourceBundle('en', 'probe')
  })
})

describe('missing key guard (test setup)', () => {
  it('throws for a key missing in en, in both languages', async () => {
    expect(() => i18n.t('common:does.not.exist')).toThrow('missing en key "common:does.not.exist"')
    await setLanguage('de')
    expect(() => i18n.t('common:does.not.exist')).toThrow('missing en key')
  })

  it('does not throw for a key missing only in de', async () => {
    i18n.addResourceBundle('en', 'probe2', { only: 'English only' })
    await setLanguage('de')
    expect(() => i18n.t('probe2:only')).not.toThrow()
    i18n.removeResourceBundle('en', 'probe2')
  })
})

describe('formatters', () => {
  it('formats currency in whole units on request, also for unknown codes', () => {
    const f = createFormatters('en')
    expect(f.formatCurrency(514.76, 'USD', { maximumFractionDigits: 0 })).toBe('$515')
    expect(f.formatCurrency(89, 'EUR', { maximumFractionDigits: 0 })).toBe('€89')
    expect(f.formatCurrency(45.5, 'EURO', { maximumFractionDigits: 0 })).toBe('46 EURO')
    expect(f.formatCurrency(45.5, 'EURO')).toBe('45.5 EURO')
  })

  it('format dates and numbers for de', () => {
    const f = createFormatters('de')
    expect(f.formatDate('2026-11-11')).toBe('11.11.2026')
    expect(f.formatCurrency(1234.56, 'EUR').replace(/\s/g, ' ')).toBe('1.234,56 €')
    expect(f.formatNumber(1234.5)).toBe('1.234,5')
  })

  it('format dates and numbers for en', () => {
    const f = createFormatters('en')
    expect(f.formatDate('2026-11-11')).toBe('11/11/2026')
    expect(f.formatCurrency(1234.56, 'EUR')).toBe('€1,234.56')
    expect(f.formatDateRange('2027-05-01', '2027-05-08')).toBe('May 1 – May 8, 2027')
  })

  it('formatTime shows the same instant in the given zone, independent of the runner zone', () => {
    const instant = Date.UTC(2026, 5, 21, 12, 30)
    for (const language of ['en', 'de'] as const) {
      const f = createFormatters(language)
      const clock = (s: string) => s.replace(/\s/g, ' ')
      expect(clock(f.formatTime(instant, 'Europe/Lisbon'))).toBe(language === 'de' ? '13:30' : '01:30 PM')
      expect(clock(f.formatTime(instant, 'Asia/Tokyo'))).toBe(language === 'de' ? '21:30' : '09:30 PM')
      expect(clock(f.formatTime(new Date(instant).toISOString(), 'Asia/Tokyo'))).toBe(
        language === 'de' ? '21:30' : '09:30 PM',
      )
    }
  })

  it('formatTime falls back to the device zone for a missing or invalid zone', () => {
    const instant = Date.UTC(2026, 5, 21, 20, 5)
    const f = createFormatters('de')
    const device = f.formatTime(instant)
    expect(device).toMatch(/^\d{2}:\d{2}$/)
    expect(f.formatTime(instant, 'Not/AZone')).toBe(device)
    expect(f.formatTime(instant, null)).toBe(device)
  })

  it('formats the date range and daily budget in the active language', async () => {
    await renderWithI18n(<Probe />, { language: 'de' })
    expect(screen.getByTestId('date')).toHaveTextContent('11.11.2026')
    expect(createFormatters('de').formatDateRange('2027-05-01', '2027-05-08')).toBe('1. Mai – 8. Mai 2027')
    expect(createFormatters('en').formatWeekday('2026-12-01')).toBe('Tue')
    expect(createFormatters('de').formatWeekday('2026-12-01')).toBe('Di')
  })

  it('formats dates, numbers, currency and clock time for es', () => {
    const f = createFormatters('es')
    expect(f.formatDate('2026-11-05')).toBe('05/11/2026')
    expect(f.formatNumber(1234567.5)).toBe('1.234.567,5')
    // es groups only from five digits
    expect(f.formatNumber(1234.5)).toBe('1234,5')
    expect(f.formatCurrency(12.5, 'EUR')).toBe('12,50\u00a0€')
    expect(f.formatCurrency(12345.6, 'EUR')).toBe('12.345,60\u00a0€')
    expect(f.formatTime(Date.UTC(2026, 5, 21, 21, 17), 'UTC')).toBe('21:17')
    expect(f.formatWeekday('2026-12-01')).toBe('mar')
  })

  it('formats dates, numbers, currency and clock time for fr', () => {
    const f = createFormatters('fr')
    expect(f.formatDate('2026-11-05')).toBe('05/11/2026')
    expect(f.formatNumber(1234567.5)).toBe('1\u202f234\u202f567,5')
    expect(f.formatCurrency(12.5, 'EUR')).toBe('12,50\u00a0€')
    expect(f.formatCurrency(1234.56, 'EUR')).toBe('1\u202f234,56\u00a0€')
    expect(f.formatTime(Date.UTC(2026, 5, 21, 21, 17), 'UTC')).toBe('21:17')
    expect(f.formatWeekday('2026-12-01')).toBe('mar.')
  })
})

describe('clock and list formatters', () => {
  it('formats wall-clock times in 24 h form, the end of day as 24:00', () => {
    const f = createFormatters('en')
    expect(f.formatClock('09:05')).toBe('09:05')
    expect(f.formatClock('18:00')).toBe('18:00')
    expect(f.formatClock('24:00')).toBe('24:00')
  })

  it('joins items as a language-correct list', () => {
    expect(createFormatters('en').formatList(['10:00', '12:00'])).toBe('10:00 and 12:00')
    expect(createFormatters('de').formatList(['10:00', '12:00'])).toBe('10:00 und 12:00')
  })
})
