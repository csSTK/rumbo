import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { priceTier, tierSymbol } from '../../shared/priceLevel/priceLevel'
import { adviceUrl } from './adviceLinks'
import { countryBasics } from './countryBasics'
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
  const name = displayName('region', code.toUpperCase(), language) ?? code.toUpperCase()
  const tier = priceTier(code)
  const symbol = tierSymbol(tier)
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
          {basics.emergency.length > 0 && (
            <div className="essentials-card__row">
              <dt>{t('emergency')}</dt>
              <dd className="essentials-card__numbers">
                {basics.emergency.map((e) => (
                  <a
                    key={`${e.kind}-${e.number}`}
                    className="essentials-card__number"
                    href={`tel:${e.number}`}
                    aria-label={t('emergencyCall', { kind: t(`emergencyKind.${e.kind}`), number: e.display ?? e.number })}
                  >
                    {t(`emergencyKind.${e.kind}`)} {e.display ?? e.number}
                  </a>
                ))}
              </dd>
            </div>
          )}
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
          {' '}<span className="essentials__sr">{t('newTab')}</span>
        </a>
      </div>
    </article>
  )
}
