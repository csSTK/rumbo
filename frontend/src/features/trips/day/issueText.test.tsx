import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { i18n } from '../../../shared/i18n'
import type { Issue } from '../api'
import { stickersQuery, type StickerInfo } from '../../tolls/api'
import { useIssueText } from './issueText'

const base = { severity: 'warning', day_id: 'd1', stop_id: null } as const
const make = (code: Issue['code'] | string, params: Issue['params'], message = 'English fallback.'): Issue =>
  ({ ...base, code, params, message }) as Issue

function text(issue: Issue, language: 'en' | 'de' | 'es' | 'fr'): string {
  void i18n.changeLanguage(language)
  return renderHook(() => useIssueText()(issue)).result.current
}

describe('useIssueText', () => {
  it.each<[string, Issue, string]>([
    ['drive_time_exceeded', make('drive_time_exceeded', { day: 2, hours: 9.5, limit_hours: 8 }), 'Tag 2: 9,5 Std. Fahrt (Limit 8 Std.).'],
    ['day_overfull', make('day_overfull', { day: 1, hours: 15, window_start: '08:00', window_end: '22:00', window_hours: 14 }), 'Tag 1 braucht 15 Std., aber 08:00-22:00 hat nur 14 Std.'],
    ['day_overfull with transport', make('day_overfull', { day: 1, hours: 6, window_start: '08:00', window_end: '22:00', window_hours: 14, transport_hours: 10 }), 'Tag 1 braucht 6 Std., aber 08:00-22:00 hat nur 14 Std., davon 10 Std. unterwegs.'],
    ['stop before arrival', make('stop_outside_presence', { day: 1, name: 'Hotel', time: '06:00', kind: 'flight', number: 'LH 720', boundary: 'arrival', transport_time: '07:30' }), 'Tag 1: Hotel um 06:00 ist vor der Ankunft per Flug LH 720 (07:30).'],
    ['stop after departure', make('stop_outside_presence', { day: 2, name: 'Museum', time: '14:00', kind: 'train', number: 'ICE 1', boundary: 'departure', transport_time: '13:10' }), 'Tag 2: Museum um 14:00 ist nach der Abfahrt per Zug ICE 1 (13:10).'],
    ['stop during transport without number', make('stop_outside_presence', { day: 2, name: 'Hafen', time: '10:00', kind: 'ferry', number: '', boundary: 'during', transport_time: '09:30' }), 'Tag 2: Hafen um 10:00 liegt mitten in der Reise per Fähre.'],
    ['stop before arrival without name or number', make('stop_outside_presence', { day: 1, name: '', time: '06:00', kind: 'bus', number: '', boundary: 'arrival', transport_time: '07:30' }), 'Tag 1: Ein Stopp um 06:00 ist vor der Ankunft per Bus (07:30).'],
    ['closed', make('closed', { name: 'Museum', date: '2026-11-09', time: '20:00' }), 'Museum hat laut OpenStreetMap am 09.11.2026 um 20:00 eventuell geschlossen.'],
    ['closed on a holiday', make('closed', { name: 'Museum', date: '2026-11-09', time: '20:00', holiday: 'Tag der Arbeit' }), 'Museum hat laut OpenStreetMap am 09.11.2026 eventuell geschlossen (Tag der Arbeit).'],
    ['closed unnamed', make('closed', { name: '', date: '2026-11-09', time: '20:00' }), 'Ein Stopp hat laut OpenStreetMap am 09.11.2026 um 20:00 eventuell geschlossen.'],
    ['closes_during_visit', make('closes_during_visit', { day: 1, name: 'Museum', time: '16:30', closes: '17:00' }), 'Museum schließt laut OpenStreetMap eventuell um 17:00, bevor dein Besuch endet (Ankunft 16:30).'],
    ['closes_during_visit unnamed', make('closes_during_visit', { day: 1, name: '', time: '16:30', closes: '17:00' }), 'Ein Stopp schließt laut OpenStreetMap eventuell um 17:00, bevor dein Besuch endet (Ankunft 16:30).'],
    ['closed_all_day', make('closed_all_day', { day: 1, name: 'Museum', date: '2026-11-09' }), 'Museum hat laut OpenStreetMap am 09.11.2026 eventuell ganztägig geschlossen.'],
    ['closed_all_day on a holiday', make('closed_all_day', { day: 1, name: 'Museum', date: '2026-11-09', holiday: 'Tag der Arbeit' }), 'Museum hat laut OpenStreetMap am 09.11.2026 eventuell ganztägig geschlossen (Tag der Arbeit).'],
    ['no_overnight', make('no_overnight', { day: 3 }), 'Tag 3 hat keine Übernachtung.'],
    ['ev_range', make('ev_range', { km: 350, range_km: 300 }), 'Diese Fahrt (350 km) ist länger als deine Reichweite von 300 km. Plane einen Ladestopp ein.'],
    ['budget', make('budget', { day: 1, total_minor: 6000, limit_minor: 5000, currency: 'EUR' }), 'Tag 1 kostet geplant 60,00\u00a0€, mehr als dein Tagesbudget von 50,00\u00a0€.'],
    ['unresolved_place', make('unresolved_place', { name: 'Nowhere' }), 'Nowhere konnte keinem echten Ort zugeordnet werden.'],
    ['weather heavy_rain', make('weather', { day: 1, problem: 'heavy_rain', mm: 25 }), 'Tag 1: Starkregen angesagt (25 mm).'],
    ['weather likely_rain', make('weather', { day: 1, problem: 'likely_rain', mm: 12, chance: 85 }), 'Tag 1: Regen wahrscheinlich (12 mm, 85 % Wahrscheinlichkeit).'],
    ['weather strong_gusts', make('weather', { day: 1, problem: 'strong_gusts', kmh: 80 }), 'Tag 1: Starke Böen angesagt (80 km/h).'],
    ['toll', make('toll', { countries: 'AT,DE' }), 'Für die Fahrt zu diesem Stopp brauchst du Maut oder eine Vignette in Österreich, Deutschland.'],
    ['stay unresolved', make('unresolved_place', { name: 'Porto', stay: 1 }), 'Der Aufenthaltsort „Porto“ wurde auf der Karte nicht gefunden.'],
    ['unpaved_road', make('unpaved_road', { day: 2, from: 'Porto', to: 'Lisbon', km: 2.4 }), 'Tag 2: Die Strecke von Porto nach Lisbon hat 2,4 km unbefestigte Straße.'],
    ['unpaved_road from the origin', make('unpaved_road', { day: 1, from: '', to: 'Porto', km: 12, origin_end: 'start' }), 'Tag 1: Die Strecke von Start und Ziel nach Porto hat 12 km unbefestigte Straße.'],
    ['ferry_on_leg', make('ferry_on_leg', { day: 2, from: 'Split', to: 'Hvar' }), 'Tag 2: Die Strecke von Split nach Hvar nutzt eine Fähre. Buche sie rechtzeitig.'],
    ['ferry_on_leg back to the origin', make('ferry_on_leg', { day: 3, from: 'Hvar', to: '', origin_end: 'end' }), 'Tag 3: Die Strecke von Hvar nach Start und Ziel nutzt eine Fähre. Buche sie rechtzeitig.'],
    ['ferry_on_leg unnamed stop', make('ferry_on_leg', { day: 3, from: 'A stop', to: 'Hvar' }), 'Tag 3: Die Strecke von einem Stopp nach Hvar nutzt eine Fähre. Buche sie rechtzeitig.'],
    ['driving_after_dark', make('driving_after_dark', { day: 2, name: 'Hvar', arrival: '21:15', minutes_after_sunset: 45 }), 'Tag 2: Du kommst um 21:15 in Hvar an, 45 Min. nach Sonnenuntergang.'],
    ['driving_after_dark during polar night', make('driving_after_dark', { day: 1, name: 'Tromsø', arrival: '23:30', polar_night: 1 }), 'Tag 1: Du kommst um 23:30 in Tromsø an – es ist Polarnacht.'],
    ['driving_after_dark unnamed stop', make('driving_after_dark', { day: 2, name: 'A stop', arrival: '21:15', minutes_after_sunset: 45 }), 'Tag 2: Du kommst um 21:15 an einem Stopp an, 45 Min. nach Sonnenuntergang.'],
    ['driving_after_dark unnamed stop during polar night', make('driving_after_dark', { day: 1, name: '', arrival: '23:30', polar_night: 1 }), 'Tag 1: Du kommst um 23:30 an einem Stopp an – es ist Polarnacht.'],
    ['weather heat', make('weather', { day: 1, problem: 'heat', temp: 40 }), 'Tag 1: Große Hitze angesagt (40 °C).'],
  ])('renders %s in German from params', (_name, issue, expected) => {
    expect(text(issue, 'de')).toBe(expected)
  })

  // An unnamed stop reaches the client as an empty name plus a *_unnamed flag (never English text);
  // the origin side is "" and named by origin_end. Older servers sent the literal "A stop".
  describe('unnamed stops in leg warnings', () => {
    const ferry = (params: Issue['params']) => make('ferry_on_leg', { day: 3, ...params })
    // from/to phrases carry their own preposition (de dative, fr elision), per side and kind.
    const SENT = {
      de: (ft: string) => `Tag 3: Die Strecke ${ft} nutzt eine Fähre. Buche sie rechtzeitig.`,
      es: (ft: string) => `Día 3: el tramo ${ft} usa un ferri. Resérvalo con tiempo.`,
      fr: (ft: string) => `Jour 3\u00a0: le trajet ${ft} emprunte un ferry. Réserve-le à temps.`,
    }
    const CASES: [string, Issue['params'], Record<'de' | 'es' | 'fr', string>][] = [
      ['unnamed from', { from: '…', from_unnamed: 1, to: 'Hvar' }, { de: 'von einem Stopp nach Hvar', es: 'de una parada a Hvar', fr: 'd’une étape à Hvar' }],
      ['unnamed to', { from: 'Split', to: '…', to_unnamed: 1 }, { de: 'von Split zu einem Stopp', es: 'de Split a una parada', fr: 'de Split à une étape' }],
      ['both unnamed', { from: '…', from_unnamed: 1, to: '…', to_unnamed: 1 }, { de: 'von einem Stopp zu einem Stopp', es: 'de una parada a una parada', fr: 'd’une étape à une étape' }],
      ['origin to unnamed', { from: '', to: '…', to_unnamed: 1, origin_end: 'start' }, { de: 'von Start und Ziel zu einem Stopp', es: 'de Inicio y fin a una parada', fr: 'de Départ et retour à une étape' }],
      ['unnamed to origin', { from: '…', from_unnamed: 1, to: '', origin_end: 'end' }, { de: 'von einem Stopp nach Start und Ziel', es: 'de una parada a Inicio y fin', fr: 'd’une étape à Départ et retour' }],
      ['named', { from: 'Split', to: 'Hvar' }, { de: 'von Split nach Hvar', es: 'de Split a Hvar', fr: 'de Split à Hvar' }],
    ]
    describe.each(['de', 'es', 'fr'] as const)('ferry_on_leg in %s', (lang) => {
      it.each(CASES)('%s', (_n, params, want) => {
        expect(text(ferry(params), lang)).toBe(SENT[lang](want[lang]))
      })
    })

    it('has English phrases for the catalog (the English text itself is the server message)', () => {
      void i18n.changeLanguage('en')
      expect(i18n.t('day:issues.legFromUnnamed')).toBe('from a stop')
      expect(i18n.t('day:issues.legToUnnamed')).toBe('to a stop')
      expect(i18n.t('day:issues.legFrom', { name: 'Split' })).toBe('from Split')
      expect(i18n.t('day:issues.legTo', { name: 'Hvar' })).toBe('to Hvar')
    })

    it('keeps the legacy server literal "A stop" readable', () => {
      expect(text(ferry({ from: 'A stop', to: 'Hvar' }), 'de')).toBe(SENT.de('von einem Stopp nach Hvar'))
    })

    it('shows the unnamed stop for unpaved_road too', () => {
      expect(text(make('unpaved_road', { day: 1, from: '…', from_unnamed: 1, to: 'Porto', km: 3 }), 'de')).toBe(
        'Tag 1: Die Strecke von einem Stopp nach Porto hat 3 km unbefestigte Straße.',
      )
    })

    it.each<['de' | 'fr', string]>([
      ['de', 'Tag 2: Du kommst um 21:15 an einem Stopp an, 45 Min. nach Sonnenuntergang.'],
      ['fr', 'Jour 2\u00a0: tu arrives à une étape à 21:15, 45 min après le coucher du soleil.'],
    ])('words an unnamed driving_after_dark stop in %s', (lang, want) => {
      expect(text(make('driving_after_dark', { day: 2, name: '', arrival: '21:15', minutes_after_sunset: 45 }), lang)).toBe(want)
    })

    it('shows something sensible for an empty driving_after_dark name', () => {
      expect(text(make('driving_after_dark', { day: 2, name: '', arrival: '21:15', minutes_after_sunset: 45 }), 'es')).toBe(
        'Día 2: llegas a una parada a las 21:15, 45 min después de la puesta de sol.',
      )
    })
  })

  it.each<['es' | 'fr', string, RegExp]>([
    ['es', 'según OpenStreetMap', /puede|quizá/],
    ['fr', 'selon OpenStreetMap', /peut-être/],
  ])('words opening hours as possible and names the source in %s', (lang, source, hedge) => {
    const base = { day: 1, name: 'Museum', date: '2026-11-09', time: '16:30', closes: '17:00' }
    for (const code of ['closed', 'closes_during_visit', 'closed_all_day'] as const) {
      for (const holiday of code === 'closes_during_visit' ? [undefined] : [undefined, 'Tag der Arbeit']) {
        const out = text(make(code, holiday ? { ...base, holiday } : base), lang)
        expect(out).toContain(source)
        expect(out).toMatch(hedge)
      }
    }
  })

  it('renders routing_unavailable without params', () => {
    expect(text(make('routing_unavailable', undefined), 'de')).toBe(
      'Einige Fahrzeiten konnten nicht berechnet werden, deshalb übersehen die Prüfungen eventuell Probleme.',
    )
  })

  it.each<[Issue, string]>([
    [make('drive_time_exceeded', { day: 2, hours: 6, limit_hours: 4 }, 'Day 2 has 6.0 h of driving (limit 4.0 h).'), 'Day 2 has 6.0 h of driving (limit 4.0 h).'],
    [make('closed', { name: 'Museum', date: '2026-11-09', time: '20:00' }, 'Museum may be closed on Mon 09 Nov at 20:00, according to OpenStreetMap.'), 'Museum may be closed on Mon 09 Nov at 20:00, according to OpenStreetMap.'],
    [make('closed', { name: 'Museum', date: '2026-11-09', time: '20:00', holiday: 'Labour Day' }, 'Museum may be closed on Mon 09 Nov (Labour Day), according to OpenStreetMap.'), 'Museum may be closed on Mon 09 Nov (Labour Day), according to OpenStreetMap.'],
    [make('closes_during_visit', { day: 1, name: 'Museum', time: '16:30', closes: '17:00' }, 'Museum may close at 17:00, before the visit ends on Mon 09 Nov, according to OpenStreetMap.'), 'Museum may close at 17:00, before the visit ends on Mon 09 Nov, according to OpenStreetMap.'],
    [make('closed_all_day', { day: 1, name: 'Museum', date: '2026-11-09', holiday: 'Labour Day' }, 'Museum may be closed all day on Mon 09 Nov (Labour Day), according to OpenStreetMap.'), 'Museum may be closed all day on Mon 09 Nov (Labour Day), according to OpenStreetMap.'],
    [make('weather', { day: 1, problem: 'likely_rain', mm: 12, chance: 85 }, 'Day 1: likely rain (12 mm, 85% chance) forecast.'), 'Day 1: likely rain (12 mm, 85% chance) forecast.'],
    [make('stop_outside_presence', { day: 1, name: 'Hotel', time: '06:00', kind: 'flight', number: 'LH 720', boundary: 'arrival', transport_time: '07:30' }, 'Day 1: Hotel at 06:00 is before your flight LH 720 arrives (07:30).'), 'Day 1: Hotel at 06:00 is before your flight LH 720 arrives (07:30).'],
    [make('unpaved_road', { day: 2, from: 'Porto', to: 'Lisbon', km: 2.4 }, 'Day 2: 2.4 km unpaved.'), 'Day 2: 2.4 km unpaved.'],
    [make('ferry_on_leg', { day: 2, from: 'Split', to: 'Hvar' }, 'Day 2: ferry.'), 'Day 2: ferry.'],
    [make('driving_after_dark', { day: 2, name: 'Hvar', arrival: '21:15', minutes_after_sunset: 45 }, 'Day 2: you arrive at Hvar at 21:15, 45 min after sunset.'), 'Day 2: you arrive at Hvar at 21:15, 45 min after sunset.'],
  ])('shows the server message exactly in English', (issue, expected) => {
    expect(text(issue, 'en')).toBe(expected)
  })

  it('formats budget amounts with the currency formatter in English', () => {
    const issue = make('budget', { day: 1, total_minor: 2527800, limit_minor: 500000, currency: 'EUR' }, 'Day 1 is planned at 25278.00 EUR, over the daily budget of 5000.00 EUR.')
    expect(text(issue, 'en')).toBe('Day 1 is planned at €25,278.00, over the daily budget of €5,000.00.')
  })

  it('falls back to the server message for an unknown code', () => {
    expect(text(make('some_new_code', { day: 1 }, 'Toll ahead.'), 'de')).toBe('Toll ahead.')
  })

  it('falls back to the server message without params or with an unknown weather problem', () => {
    expect(text(make('no_overnight', undefined, 'Day 3 has no place to sleep.'), 'de')).toBe('Day 3 has no place to sleep.')
    expect(text(make('unpaved_road', undefined, 'Unpaved.'), 'de')).toBe('Unpaved.')
    expect(text(make('ferry_on_leg', undefined, 'Ferry.'), 'de')).toBe('Ferry.')
    expect(text(make('driving_after_dark', { day: 1, name: 'Hvar', arrival: '21:00' }, 'Late.'), 'de')).toBe('Late.')
    expect(text(make('weather', { day: 1, problem: 'fog' }, 'Fog.'), 'de')).toBe('Fog.')
  })

  describe('low_emission_zone', () => {
    const STICKERS: StickerInfo[] = [
      { country_code: 'FR', sticker: 'crit_air', requirement: 'sticker', info_url: 'https://example.test/fr', as_of: '2026-12-07' },
      { country_code: 'BE', sticker: 'lez_registration', requirement: 'registration', info_url: 'https://example.test/be', as_of: '2026-12-07' },
    ]
    const lez = (zones: { name: string; country_code: string }[], message = 'Your drive crosses a low-emission zone (Paris); check the entry rules for your vehicle.') =>
      ({ ...base, code: 'low_emission_zone', message, params: { day: 2, zones, countries: [...new Set(zones.map((z) => z.country_code))].sort() } }) as unknown as Issue
    function withStickers(issue: Issue, language: 'en' | 'de', stickers: StickerInfo[] | null = STICKERS): string {
      void i18n.changeLanguage(language)
      const client = new QueryClient()
      if (stickers) client.setQueryData(stickersQuery.queryKey, stickers)
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
      return renderHook(() => useIssueText()(issue), { wrapper }).result.current
    }

    it('names the zones and the sticker of a country with an entry (en)', () => {
      expect(withStickers(lez([{ name: 'Paris', country_code: 'FR' }, { name: 'Lyon', country_code: 'FR' }]), 'en')).toBe(
        "Day 2: your drive crosses a low-emission zone (Paris, Lyon). In France you may need a sticker (Crit'Air).",
      )
    })

    it('names the zones and the sticker of a country with an entry (de)', () => {
      expect(withStickers(lez([{ name: 'Paris', country_code: 'FR' }]), 'de')).toBe(
        "Tag 2: Deine Fahrt führt durch eine Umweltzone (Paris). In Frankreich brauchst du eventuell eine Plakette (Crit'Air).",
      )
    })

    it('words a registration and a country without an entry as check local rules', () => {
      const issue = lez([{ name: 'Brussels', country_code: 'BE' }, { name: 'Milano', country_code: 'IT' }])
      expect(withStickers(issue, 'en')).toBe(
        'Day 2: your drive crosses a low-emission zone (Brussels, Milano). In Belgium you may need to register (Brussels LEZ registration). In Italy, check local rules.',
      )
      expect(withStickers(issue, 'de')).toContain('In Italien: Prüfe die lokalen Regeln.')
    })

    it('says check local rules for every country while the sticker table is not loaded', () => {
      expect(withStickers(lez([{ name: 'Paris', country_code: 'FR' }]), 'en', null)).toBe(
        'Day 2: your drive crosses a low-emission zone (Paris). In France, check local rules.',
      )
    })

    it('works without zone names and without a query client', () => {
      void i18n.changeLanguage('en')
      const issue = lez([{ name: '', country_code: 'FR' }])
      expect(renderHook(() => useIssueText()(issue)).result.current).toBe('Day 2: your drive crosses a low-emission zone. In France, check local rules.')
    })

    it('treats a null zone name like a missing one', () => {
      void i18n.changeLanguage('en')
      const issue = lez([{ name: null as unknown as string, country_code: 'FR' }])
      expect(renderHook(() => useIssueText()(issue)).result.current).toBe('Day 2: your drive crosses a low-emission zone. In France, check local rules.')
    })

    it('falls back to the server message without params', () => {
      expect(text(make('low_emission_zone', undefined, 'LEZ ahead.'), 'de')).toBe('LEZ ahead.')
    })
  })
})
