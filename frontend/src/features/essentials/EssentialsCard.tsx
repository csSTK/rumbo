import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { NewTabHint } from '../../shared/ui/NewTabHint'
import { useFormatters } from '../../shared/i18n'
import { priceTier, tierSymbol } from '../../shared/priceLevel/priceLevel'
import { adviceUrl } from './adviceLinks'
import { countryBasics, isUnconfirmedNumber, type EmergencyNumber } from './countryBasics'
import './essentials.css'

function displayName(type: 'region' | 'currency', code: string, language: string): string | null {
  try {
    return new Intl.DisplayNames([language], { type, fallback: 'none' }).of(code) ?? null
  } catch {
    return null
  }
}

/** The basics of one country for travellers: plugs, voltage, emergency numbers, driving side, currency, tipping, price tier. */
export function EssentialsCard({ code }: { code: string }) {
  const { t, i18n } = useTranslation('essentials')
  const { formatDate, language } = useFormatters()
  const basics = countryBasics(code)
  const noteId = useId()
  const name = displayName('region', code.toUpperCase(), language) ?? code.toUpperCase()
  const tier = priceTier(code)
  const symbol = tierSymbol(tier)
  const confirmed = basics?.emergency.filter((e) => !isUnconfirmedNumber(code, e)) ?? []
  const unconfirmed = basics?.emergency.filter((e) => isUnconfirmedNumber(code, e)) ?? []
  const numberLink = (e: EmergencyNumber, describedBy?: string) => (
    <a
      key={`${e.kind}-${e.number}`}
      className="essentials-card__number"
      href={`tel:${e.number}`}
      aria-describedby={describedBy}
      aria-label={t('emergencyCall', { kind: t(`emergencyKind.${e.kind}`), number: e.display ?? e.number })}
    >
      {t(`emergencyKind.${e.kind}`)} {e.display ?? e.number}
    </a>
  )
  const currencyName = basics ? displayName('currency', basics.currency, language) : null

  return (
    <article className="essentials-card">
      <h2 className="essentials-card__title">{name}</h2>
      {!basics ? (
        <p className="essentials-card__meta">{t('noData')}</p>
      ) : (
        <dl className="essentials-card__list">
          <div className="essentials-card__row">
            <dt>{t('plugs')}</dt>
            <dd>{basics.plugs.join(', ')}</dd>
          </div>
          <div className="essentials-card__row">
            <dt>{t('voltage')}</dt>
            <dd>{t('voltageValue', { volts: basics.voltage })}</dd>
          </div>
          <div className="essentials-card__row essentials-card__row--emergency">
            <dt>{t('emergency')}</dt>
            {basics.emergency.length === 0 ? (
              <dd className="essentials-card__note">{t('noEmergency')}</dd>
            ) : (
              <dd className="essentials-card__numbers">
                {confirmed.map((e) => numberLink(e))}
                {unconfirmed.length > 0 && (
                  <span className="essentials-card__unconfirmed">
                    <span className="essentials-card__numbers">{unconfirmed.map((e) => numberLink(e, noteId))}</span>
                    <span id={noteId} className="essentials-card__note">
                      {t('emergencyUnconfirmed')}
                    </span>
                  </span>
                )}
              </dd>
            )}
          </div>
          <div className="essentials-card__row">
            <dt>{t('driving')}</dt>
            <dd>{t(`drivingSide.${basics.driving}`)}</dd>
          </div>
          <div className="essentials-card__row">
            <dt>{t('currency')}</dt>
            <dd>{currencyName ? `${currencyName} (${basics.currency})` : basics.currency}</dd>
          </div>
          <div className="essentials-card__row">
            <dt>{t('tipping')}</dt>
            <dd>{t(`tippingNorm.${basics.tipping}`)}</dd>
          </div>
          {symbol && tier && (
            <div className="essentials-card__row">
              <dt>{t('priceLevel')}</dt>
              <dd>
                <span aria-label={t('priceTier', { n: tier })} role="img">
                  {symbol}
                </span>
              </dd>
            </div>
          )}
        </dl>
      )}
      <div className="essentials-card__foot">
        {basics && <span className="essentials-card__meta">{t('asOf', { date: formatDate(basics.as_of) })}</span>}
        <a
          className="essentials-card__advice"
          href={adviceUrl(code, i18n.resolvedLanguage ?? i18n.language)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('advice')}
          <NewTabHint />
        </a>
      </div>
    </article>
  )
}
