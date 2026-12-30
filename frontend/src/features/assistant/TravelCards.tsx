import { Link } from '@tanstack/react-router'
import { BedDouble, Bus, ExternalLink, Plane, Ship, TrainFront } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { NewTabHint } from '../../shared/ui/NewTabHint'
import { useFormatters } from '../../shared/i18n'
import type { TravelPlaceRef, TravelResult, TravelSearch } from './api'
import { domainMatchesProvider } from './travelDomain'
import { travelLinks, type TravelPlace, type TravelQuery } from './travelLinks'

const KIND_ICON = { flight: Plane, train: TrainFront, bus: Bus, ferry: Ship, accommodation: BedDouble } as const

const place = (p: TravelPlaceRef | null): TravelPlace | undefined =>
  p ? { name: p.name, lat: p.lat ?? undefined, lon: p.lon ?? undefined } : undefined

/** The stored query (nulls) as `travelLinks` takes it (optional fields). */
function toQuery(q: TravelSearch['query']): TravelQuery {
  return {
    kind: q.kind,
    from: place(q.from),
    to: place(q.to),
    place: place(q.place),
    depart_date: q.depart_date ?? undefined,
    return_date: q.return_date ?? undefined,
    check_in: q.check_in ?? undefined,
    check_out: q.check_out ?? undefined,
    travellers: q.travellers ?? undefined,
  }
}

/**
 * The parsed https url (href and domain), or null for anything else (such a result gets no link). The domain
 * keeps a non-default port; `userInfo` marks urls like `https://name@host`, whose domain is always shown.
 */
function httpsLink(url: string): { href: string; domain: string; userInfo: boolean } | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return null
    return { href: u.href, domain: u.host.replace(/^www\./, ''), userInfo: u.username !== '' || u.password !== '' }
  } catch {
    return null
  }
}

function ResultCard({ r }: { r: TravelResult }) {
  const { t } = useTranslation('assistant')
  const { formatDateRange, formatTime, formatCurrency, formatNumber } = useFormatters()
  const Icon = KIND_ICON[r.kind]
  const link = httpsLink(r.url)
  const domain = link && (link.userInfo || !domainMatchesProvider(r.provider, link.domain)) ? link.domain : null
  // Times are local wall-clock at the place; reading them as UTC shows them unshifted.
  const at = (local: string) => `${formatDateRange(local.slice(0, 10), null)}, ${formatTime(`${local}:00Z`, 'UTC')}`
  const price = r.price === null ? null : r.currency ? formatCurrency(r.price, r.currency, { maximumFractionDigits: 0 }) : formatNumber(Math.round(r.price))
  const priceText = price
    ? r.price_basis
      ? t('travel.approxBasis', { price, basis: t(`travel.basis.${r.price_basis}`) })
      : t('travel.approx', { price })
    : null
  const body = (
    <>
      <span className="travel__icon">
        <Icon size={20} strokeWidth={2} aria-hidden />
      </span>
      <span className="travel__text">
        <span className="travel__kind">{t(`travel.kind.${r.kind}`)}</span>
        <span className="travel__title">{r.title}</span>
        <span className="travel__meta">
          {r.depart_at && <span>{at(r.depart_at)}</span>}
          {r.arrive_at && <span>{t('travel.arrives', { time: formatTime(`${r.arrive_at}:00Z`, 'UTC') })}</span>}
          {r.check_in && r.check_out && (
            <span>{t('travel.stayDates', { checkIn: formatDateRange(r.check_in, null), checkOut: formatDateRange(r.check_out, null) })}</span>
          )}
          {priceText && <span>{priceText}</span>}
        </span>
        {r.note && <span className="travel__note">{r.note}</span>}
        <span className="travel__meta">
          {r.provider && <span>{r.provider}</span>}
          {/* travel__note looks like the meta text and wraps anywhere: a long host keeps its end visible. */}
          {domain && <span className="travel__note">{domain}</span>}
        </span>
      </span>
    </>
  )
  return (
    <li className="travel__card">
      {link ? (
        <a
          className="travel__main"
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {body}
          <ExternalLink className="travel__external" size={16} strokeWidth={2} aria-hidden />
          <NewTabHint />
        </a>
      ) : (
        <div className="travel__main">{body}</div>
      )}
    </li>
  )
}

function Search({ s }: { s: TravelSearch }) {
  const { t } = useTranslation('assistant')
  const { formatDateRange } = useFormatters()
  const links = travelLinks(toQuery(s.query))
  const q = s.query
  const label = q.kind === 'accommodation' ? (q.place?.name ?? '') : [q.from?.name, q.to?.name].filter(Boolean).join(' → ')
  // Accommodation: "Place · check-in – check-out"; transport: "From → To · date".
  const when = q.kind === 'accommodation' ? formatDateRange(q.check_in, q.check_out) : formatDateRange(q.depart_date, null)
  const heading = [label, when].filter(Boolean).join(' · ')
  return (
    <div className="travel__search">
      {heading && <h3 className="travel__heading">{heading}</h3>}
      {s.mode === 'web' && s.results.length > 0 && (
        <ul className="travel__list">
          {s.results.map((r, i) => (
            <ResultCard key={i} r={r} />
          ))}
        </ul>
      )}
      {/* Only web results are filtered; old stored failed searches also carry `false`. */}
      {s.mode === 'web' && s.site && s.site_filter_applied === false && <p className="travel__hint">{t('travel.siteNotApplied', { site: s.site })}</p>}
      {s.error && s.error !== 'search_limit' && <p className="travel__hint">{t(`travel.${s.error}`)}</p>}
      {s.mode === 'links' && s.reason === 'disabled' && (
        <p className="travel__hint">
          {t('travel.disabled')}{' '}
          <Link to="/settings/ai" className="travel__link">
            {t('travel.disabledLink')}
          </Link>
        </p>
      )}
      {s.mode === 'links' && s.reason === 'unsupported' && (
        <p className="travel__hint">
          {t('travel.unsupported')}{' '}
          <Link to="/settings/ai" className="travel__link">
            {t('travel.disabledLink')}
          </Link>
        </p>
      )}
      {links.length > 0 && (
        <div role="group" aria-label={`${t('travel.searchOn')} ${label}`} className="travel__links">
          <span className="travel__links-label" aria-hidden>
            {t('travel.searchOn')}
          </span>
          {links.map((l) => (
            <a key={l.site} className="travel__chip" href={l.url} target="_blank" rel="noopener noreferrer">
              {t(l.labelKey)}
              <ExternalLink size={14} strokeWidth={2} aria-hidden />
              <NewTabHint />
            </a>
          ))}
        </div>
      )}
    </div>
  )
}

/** The travel searches a reply ran: web results as read-only cards, then prefilled search links. Nothing here writes to the trip. */
export function TravelCards({ searches }: { searches: TravelSearch[] }) {
  const { t } = useTranslation('assistant')
  if (searches.length === 0) return null
  const hasLimit = searches.some((s) => s.error === 'search_limit')
  const hasResults = searches.some((s) => s.mode === 'web' && s.results.length > 0)
  return (
    <section className="travel" aria-label={t('travel.region')}>
      {searches.map((s, i) => (
        <Search key={i} s={s} />
      ))}
      {hasResults && <p className="travel__hint">{t('travel.estimateNote')}</p>}
      {hasLimit && <p className="travel__hint">{t('travel.search_limit')}</p>}
      <p className="travel__hint">{t('travel.afterBooking')}</p>
    </section>
  )
}
