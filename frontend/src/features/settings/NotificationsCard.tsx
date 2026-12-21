import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import '../../shared/ui/switch.css'
import {
  pushPreferencesKey,
  pushPreferencesQuery,
  savePushPreferences,
  type PushGroup,
  type PushPreferences,
} from '../notifications/api'
import { usePushSubscription, type PushStatus } from '../notifications/push'

const HINTS: Partial<Record<PushStatus, string>> = {
  unsupported: 'push.unsupported',
  'ios-install': 'push.iosInstall',
  'not-configured': 'push.notConfigured',
  denied: 'push.denied',
}

/** Settings card: turn push notifications on or off for this device (the permission is asked on tap). */
export function NotificationsCard() {
  const { t } = useTranslation('notifications')
  const online = useOnlineStatus()
  const { status, busy, failed, enable, disable, native, ended } = usePushSubscription()
  const nativeHint = status === 'denied' ? 'push.deniedNative' : status === 'not-configured' ? 'push.notConfiguredNative' : undefined
  const hint = (native && nativeHint) || HINTS[status]
  const usable = (status === 'on' || status === 'off') && online && !busy
  return (
    <div className="settings__card">
      <h2 className="settings__heading">{t('push.heading')}</h2>
      <label className="settings__row settings__switch-row">
        <span>{t('push.toggle')}</span>
        <input
          type="checkbox"
          role="switch"
          className="switch"
          aria-describedby={ended ? 'push-ended-hint' : undefined}
          checked={status === 'on'}
          disabled={!usable}
          onChange={() => void (status === 'on' ? disable() : enable())}
        />
      </label>
      {ended && (
        <p id="push-ended-hint" className="settings__hint">
          {t('push.ended')}
        </p>
      )}
      <p className="settings__text">{hint ? t(hint) : t('push.intro')}</p>
      {!online && (status === 'on' || status === 'off') && (
        <p role="status" className="settings__text">
          {t('push.offline')}
        </p>
      )}
      <KindSwitches online={online} />
      {failed && (
        <p role="alert" className="settings__notice">
          {failed === 'enable' ? t('push.enableError') : t('push.disableError')}
        </p>
      )}
    </div>
  )
}

/** One switch per kind group: which news may arrive as push (online only, optimistic, resynced from the server on a failed save). */
function KindSwitches({ online }: { online: boolean }) {
  const { t } = useTranslation('notifications')
  const client = useQueryClient()
  const { data, isPending, isError } = useQuery(pushPreferencesQuery)
  const [failed, setFailed] = useState(false)
  const setGroup = (group: PushGroup, enabled: boolean) =>
    client.setQueryData<PushPreferences>(pushPreferencesKey, (old) =>
      old && { items: old.items.map((i) => (i.group === group ? { ...i, enabled } : i)) },
    )
  const save = useMutation({
    mutationFn: (vars: { group: PushGroup; enabled: boolean }) =>
      savePushPreferences([{ group: vars.group, enabled: vars.enabled }]),
    onMutate: (vars) => {
      setFailed(false)
      setGroup(vars.group, vars.enabled)
    },
    onError: () => {
      // Rolling back to !enabled is wrong when several saves of one group overlap: take the server state.
      setFailed(true)
      void client.invalidateQueries({ queryKey: pushPreferencesKey })
    },
  })
  return (
    <div className="settings__kinds">
      <h3 className="settings__subheading">{t('push.prefsHeading')}</h3>
      <p className="settings__text">{t('push.prefsIntro')}</p>
      {isPending && online && <p className="settings__text">{t('push.prefsLoading')}</p>}
      {isError && online && (
        <p role="status" className="settings__text">
          {t('push.prefsLoadError')}
        </p>
      )}
      {!online && (
        <p role="status" className="settings__text">
          {t('push.prefsOffline')}
        </p>
      )}
      {data?.items.map(({ group, enabled }) => (
        <label key={group} className="settings__row settings__switch-row">
          <span className="settings__kind-text">
            <span>{t(`push.groups.${group}.title`)}</span>
            <span className="settings__hint">{t(`push.groups.${group}.description`)}</span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={enabled}
            disabled={!online}
            onChange={(e) => save.mutate({ group, enabled: e.target.checked })}
          />
        </label>
      ))}
      {failed && (
        <p role="alert" className="settings__notice">
          {t('push.prefsSaveError')}
        </p>
      )}
    </div>
  )
}
