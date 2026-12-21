import { useTranslation } from 'react-i18next'

/** Screen-reader text for a link that opens in a new tab; put it inside the link, after its label. */
export function NewTabHint() {
  const { t } = useTranslation('common')
  return (
    <>
      {' '}
      <span className="visually-hidden">{t('newTab')}</span>
    </>
  )
}

/** For links whose aria-label replaces their content: appends the new-tab hint to the label. */
export function useNewTabLabel(): (label: string) => string {
  const { t } = useTranslation('common')
  return (label) => `${label} ${t('newTab')}`
}
