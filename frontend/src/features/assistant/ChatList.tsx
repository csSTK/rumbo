import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { useFormatters } from '../../shared/i18n'
import { RowMenu } from '../../shared/ui/RowMenu'
import { type ChatSession, deleteSession, listSessions, renameSession } from './api'
import { MoreIcon } from './icons'

/** The chat's title; one without a first message yet is named after the day it was started. */
export const chatTitle = (t: TFunction<'assistant'>, formatDateTime: (iso: string) => string, chat: ChatSession) =>
  chat.title || t('list.fallback', { date: formatDateTime(chat.created_at) })

const newestFirst = (chats: ChatSession[]) => [...chats].sort((a, b) => b.last_message_at.localeCompare(a.last_message_at))

type Edit = { id: string; kind: 'rename' | 'delete' }

/** My chats of this trip: open one, rename it or delete it. Online only. */
export function ChatList({
  tripId,
  openId,
  online,
  onPick,
  onDeleted,
}: {
  tripId: string
  openId: string | null
  online: boolean
  onPick: (chat: ChatSession) => void
  /** `next` is the most recent chat left, if any. */
  onDeleted: (id: string, next: ChatSession | undefined) => void
}) {
  const { t } = useTranslation('assistant')
  const { formatDateTime } = useFormatters()
  const client = useQueryClient()
  const queryKey = ['chat-sessions', tripId]
  // Fetched again on every opening: a new chat gets its title with its first message.
  const query = useQuery({ queryKey, queryFn: () => listSessions(tripId), refetchOnMount: 'always' })
  const chats = newestFirst(query.data ?? [])
  const [edit, setEdit] = useState<Edit | null>(null)
  const [title, setTitle] = useState('')
  const [failed, setFailed] = useState<Edit | null>(null)
  const [busy, setBusy] = useState(false)
  const [focusId, setFocusId] = useState<string | null>(null) // the row whose menu gets focus back
  const triggers = useRef(new Map<string, HTMLButtonElement>())
  const rows = useRef(new Map<string, HTMLButtonElement>())

  useEffect(() => {
    if (focusId === null) return
    const target = triggers.current.get(focusId) ?? rows.current.get(focusId)
    target?.focus()
    setFocusId(null)
  }, [focusId])

  const start = (kind: Edit['kind'], chat: ChatSession) => {
    setFailed(null)
    setTitle(chat.title ?? '')
    setEdit({ id: chat.id, kind })
  }
  const stop = (id: string) => {
    setEdit(null)
    setFocusId(id) // the focused field or button unmounts
  }
  const onEditKey = (e: KeyboardEvent, id: string) => {
    if (e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation() // the list stays open
    stop(id)
  }

  /** Writes to the cache after cancelling a running fetch, which could bring the old state back. */
  const patchCache = async (change: (all: ChatSession[]) => ChatSession[]) => {
    await client.cancelQueries({ queryKey })
    client.setQueryData<ChatSession[]>(queryKey, (all) => change(all ?? []))
  }

  async function rename(e: FormEvent, id: string) {
    e.preventDefault()
    const name = title.trim()
    if (!name || busy || !online) return
    setBusy(true)
    try {
      const saved = await renameSession(id, name)
      await patchCache((all) => all.map((c) => (c.id === id ? { ...c, title: saved.title } : c)))
    } catch (err) {
      setFailed({ id, kind: 'rename' })
      if (err instanceof ApiError && err.status === 404) void query.refetch() // deleted elsewhere
    } finally {
      setBusy(false)
      stop(id)
    }
  }

  async function remove(id: string) {
    setBusy(true)
    try {
      try {
        await deleteSession(id)
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err // already gone is what was asked
      }
      await patchCache((all) => all.filter((c) => c.id !== id))
      const next = newestFirst(client.getQueryData<ChatSession[]>(queryKey) ?? [])[0]
      setEdit(null)
      setFocusId(next?.id ?? null)
      onDeleted(id, next)
    } catch {
      setFailed({ id, kind: 'delete' })
      stop(id)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="chat-list">
      {!online && (
        <p role="status" className="chat__offline">
          {t('list.offline')}
        </p>
      )}
      {query.isError && (
        <div className="chat__error-row">
          <p role="alert" className="chat__error">
            {t('list.loadFailed')}
          </p>
          <button type="button" className="chat__button" disabled={!online} onClick={() => void query.refetch()}>
            {t('retry')}
          </button>
        </div>
      )}
      {query.isPending && online && (
        <p role="status" className="chat__hint">
          {t('list.loading')}
        </p>
      )}
      {query.data && chats.length === 0 && <p className="chat__hint">{t('list.empty')}</p>}
      {chats.length > 0 && (
        <ul className="chat-list__items" aria-label={t('list.title')}>
          {chats.map((chat) => {
            const name = chatTitle(t, formatDateTime, chat)
            const current = chat.id === openId
            const editing = edit?.id === chat.id ? edit.kind : null
            return (
              <li key={chat.id} className={current ? 'chat-list__item chat-list__item--open' : 'chat-list__item'}>
                {editing === 'rename' ? (
                  <form className="chat-list__edit" onSubmit={(e) => void rename(e, chat.id)} onKeyDown={(e) => onEditKey(e, chat.id)}>
                    <input
                      className="chat-list__input"
                      aria-label={t('list.nameLabel')}
                      autoFocus
                      maxLength={200}
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                    <div className="proposal__actions">
                      <button type="button" className="chat__button" onClick={() => stop(chat.id)}>
                        {t('list.cancel')}
                      </button>
                      <button type="submit" className="chat__button chat__button--primary" disabled={!title.trim() || busy || !online}>
                        {t('list.save')}
                      </button>
                    </div>
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      className="chat-list__main"
                      ref={(el) => {
                        if (el) rows.current.set(chat.id, el)
                        else rows.current.delete(chat.id)
                      }}
                      aria-current={current ? 'true' : undefined}
                      disabled={!online && !current}
                      onClick={() => onPick(chat)}
                    >
                      <span className="chat-list__name">{name}</span>
                      <span className="chat-list__meta">
                        {formatDateTime(chat.last_message_at)}
                        {current && ` · ${t('list.current')}`}
                      </span>
                    </button>
                    {online ? (
                      <RowMenu
                        label={t('list.menu', { title: name })}
                        triggerRef={(el) => {
                          if (el) triggers.current.set(chat.id, el)
                          else triggers.current.delete(chat.id)
                        }}
                        items={[
                          { key: 'rename', label: t('list.rename'), onSelect: () => start('rename', chat) },
                          { key: 'delete', label: t('list.delete'), onSelect: () => start('delete', chat) },
                        ]}
                      />
                    ) : (
                      // The shared menu has no disabled state: offline its trigger is a plain disabled button.
                      <button type="button" className="chat__icon-button" aria-label={t('list.menu', { title: name })} disabled>
                        <MoreIcon />
                      </button>
                    )}
                  </>
                )}
                {editing === 'delete' && (
                  <div
                    role="group"
                    aria-label={t('list.confirmTitle', { title: name })}
                    className="chat__confirm chat-list__confirm"
                    onKeyDown={(e) => onEditKey(e, chat.id)}
                  >
                    <p className="chat__confirm-text">{t('list.confirmTitle', { title: name })}</p>
                    <div className="proposal__actions">
                      <button type="button" className="chat__button" autoFocus onClick={() => stop(chat.id)}>
                        {t('list.cancel')}
                      </button>
                      <button
                        type="button"
                        className="chat__button chat__button--danger"
                        disabled={busy || !online}
                        onClick={() => void remove(chat.id)}
                      >
                        {t('list.confirm')}
                      </button>
                    </div>
                  </div>
                )}
                {failed?.id === chat.id && (
                  <p role="alert" className="chat__error">
                    {t(failed.kind === 'rename' ? 'list.renameFailed' : 'list.deleteFailed')}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
