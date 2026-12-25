import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useId, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import '../../shared/ui/switch.css'
import { anyErrorText } from '../../shared/api/errorText'
import { useFormatters } from '../../shared/i18n'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { Sheet } from '../../shared/ui/Sheet'
import '../trips/create-trip-sheet.css'
import {
  calendarAccountQuery,
  calendarLinkKey,
  calendarLinkQuery,
  calendarListQuery,
  disableCalendarLink,
  enableCalendarLink,
} from './api'
import './calendarSync.css'

const POLL_MS = 4000

/**
 * Trip menu → Sync to calendar: pick one of my calendars and switch this trip's events on or off.
 * Every member manages only their own link. Online only. Rendered in a portal so a glass ancestor
 * (backdrop-filter) cannot capture its fixed layout.
 */
export function TripCalendarSheet({ tripId, viewer, onClose }: { tripId: string; viewer: boolean; onClose: () => void }) {
  const { t } = useTranslation('calendarSync')
  const { formatDateTime } = useFormatters()
  const online = useOnlineStatus()
  const client = useQueryClient()
  const selectId = useId()
  const hintId = useId()
  const account = useQuery(calendarAccountQuery)
  const connected = account.data?.status === 'active'
  const calendars = useQuery({ ...calendarListQuery, enabled: connected && online })
  const link = useQuery({
    ...calendarLinkQuery(tripId),
    enabled: account.data !== undefined,
    // Turning sync off finishes in the worker: look again until the link is gone.
    refetchInterval: (q) => (online && q.state.data?.status === 'removing' ? POLL_MS : false),
  })
  const [picked, setPicked] = useState<string | null>(null)

  const writable = (calendars.data ?? []).filter((c) => c.writable)
  const data = link.data
  const removing = data?.status === 'removing'
  const on = data?.enabled === true && !removing
  const chosen = on
    ? (data?.calendar_id ?? '')
    : (picked ?? writable.find((c) => c.primary)?.id ?? writable[0]?.id ?? '')

  const enable = useMutation({
    mutationFn: (calendarId: string) => enableCalendarLink(tripId, calendarId),
    onSuccess: (next) => client.setQueryData(calendarLinkKey(tripId), next),
  })
  const disable = useMutation({
    mutationFn: () => disableCalendarLink(tripId),
    onSuccess: () => client.invalidateQueries({ queryKey: calendarLinkKey(tripId) }),
  })
  const busy = enable.isPending || disable.isPending
  const failure = enable.error ?? disable.error

  function toggle(next: boolean) {
    enable.reset()
    disable.reset()
    if (next) enable.mutate(chosen)
    else disable.mutate()
  }

  const lastSync = [data?.last_pushed_at, data?.last_pulled_at].filter((v): v is string => !!v).sort().at(-1)
  const switchDisabled = !online || busy || removing || !data || (!on && chosen === '')

  return createPortal(
    <Sheet label={t('trip.title')} onClose={onClose}>
      <div className="sheet__form trip-calendar">
        <h2 className="sheet__title">{t('trip.title')}</h2>
        <p className="sheet__text">{t('trip.explain')}</p>
        <p className="sheet__text">{t('trip.comesBack')}</p>
        {viewer && <p className="sheet__text">{t('trip.viewerNote')}</p>}
        {!online && (
          <p role="status" className="sheet__text">
            {t('trip.offline')}
          </p>
        )}

        {((account.isPending && online) || (account.data !== undefined && link.isPending && online)) && (
          <p role="status" className="sheet__text">
            {t('trip.loading')}
          </p>
        )}
        {(account.isError || link.isError) && (
          <p role="alert" className="sheet__notice">
            {t('loadError')}
          </p>
        )}

        {account.data && !connected && (
          <>
            <p className="sheet__text">{account.data.status === 'reconnect_needed' ? t('reconnectText') : t('trip.noAccount')}</p>
            <Link to="/settings/calendar" className="trip-calendar__link">
              {t('trip.settingsLink')}
            </Link>
          </>
        )}

        {connected && (
          <>
            <div className="sheet__field">
              <label className="sheet__label" htmlFor={selectId}>
                {t('trip.calendar')}
              </label>
              <select
                id={selectId}
                className="sheet__input"
                value={chosen}
                disabled={!online || busy || on || removing}
                aria-describedby={on ? hintId : undefined}
                onChange={(e) => setPicked(e.target.value)}
              >
                {on && data?.calendar_id && !writable.some((c) => c.id === data.calendar_id) && (
                  <option value={data.calendar_id}>{data.calendar_name ?? data.calendar_id}</option>
                )}
                {writable.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {on && (
                <p id={hintId} className="sheet__text">
                  {t('trip.changeHint')}
                </p>
              )}
              {calendars.isError && (
                <p role="alert" className="sheet__notice">
                  {t('trip.calendarsError')}
                </p>
              )}
            </div>

            <label className="trip-calendar__switch-row">
              <span className="sheet__label">{t('trip.switch')}</span>
              <input
                type="checkbox"
                role="switch"
                className="switch switch--solid"
                checked={on}
                disabled={switchDisabled}
                onChange={(e) => toggle(e.target.checked)}
              />
            </label>

            {removing && (
              <p role="status" className="sheet__text">
                {t('trip.removing')}
              </p>
            )}
            {on && data?.error && (
              <div className="trip-calendar__error">
                <p role="alert" className="sheet__notice">
                  {t(`trip.error.${data.error}`)}
                </p>
                <div className="sheet__actions">
                  {data.error === 'provider_error' && (
                    <button
                      type="button"
                      className="sheet__button sheet__button--quiet"
                      disabled={!online || busy}
                      onClick={() => data.calendar_id && enable.mutate(data.calendar_id)}
                    >
                      {t('trip.error.retry')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="sheet__button sheet__button--quiet"
                    disabled={!online || busy}
                    onClick={() => toggle(false)}
                  >
                    {t('trip.error.turnOff')}
                  </button>
                </div>
              </div>
            )}
            {on && (
              <p role="status" className="sheet__text">
                {lastSync ? t('trip.lastSynced', { time: formatDateTime(lastSync) }) : t('trip.notSyncedYet')}
              </p>
            )}
          </>
        )}

        {failure && (
          <p role="alert" className="sheet__notice">
            {anyErrorText(failure)}
          </p>
        )}
        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t('trip.close')}
          </button>
        </div>
      </div>
    </Sheet>,
    document.body,
  )
}
