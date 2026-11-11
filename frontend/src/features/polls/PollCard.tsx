import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { ApiError } from '../../shared/api/apiFetch'
import { syncEngine } from '../../shared/offline/instance'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import { feasibilityQuery, scheduleKeys } from '../trips/api'
import { castVote, closePoll, deletePoll, leaders, type Poll, pollsKey, withdrawVote } from './api'

interface Props {
  tripId: string
  poll: Poll
  /** The selected day: where a winner is added; null for a poll without a day. */
  dayId: string | null
  dayLabel: string
  canEdit: boolean
  online: boolean
}

const errorText = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Try again.')

/** One poll: options with counts (tap to vote, tap again to withdraw), and for editors close + add the winner. */
export function PollCard({ tripId, poll, dayId, dayLabel, canEdit, online }: Props) {
  const client = useQueryClient()
  const [closing, setClosing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [addWinnerChoice, setAddWinner] = useState(true)
  const addWinner = dayId !== null && addWinnerChoice
  const [picked, setPicked] = useState<string | null>(null)
  const open = poll.status === 'open'
  const top = leaders(poll)
  const tie = top.length > 1
  // A pick that is no longer a tied leader (counts changed since) does not count.
  const effectivePick = top.some((o) => o.id === picked) ? picked : null

  const replace = (updated: Poll) =>
    client.setQueryData<Poll[]>(pollsKey(tripId), (all) => (all ?? []).map((p) => (p.id === updated.id ? updated : p)))

  const vote = useMutation({
    mutationFn: (optionId: string) =>
      optionId === poll.my_vote_option_id ? withdrawVote(tripId, poll.id) : castVote(tripId, poll.id, optionId),
    onSuccess: replace,
    // A closed poll or a stale view: show the server's state.
    onError: () => void client.invalidateQueries({ queryKey: pollsKey(tripId) }),
  })

  const remove = useMutation({
    mutationFn: () => deletePoll(tripId, poll.id),
    onSuccess: () =>
      client.setQueryData<Poll[]>(pollsKey(tripId), (all) => (all ?? []).filter((p) => p.id !== poll.id)),
    onError: () => void client.invalidateQueries({ queryKey: pollsKey(tripId) }),
  })

  const close = useMutation({
    mutationFn: () =>
      closePoll(tripId, poll.id, {
        add_winner_to_day: addWinner,
        ...(addWinner && dayId ? { day_id: dayId } : {}),
        ...(tie && effectivePick ? { option_id: effectivePick } : {}),
      }),
    onSuccess: async (updated) => {
      replace(updated)
      setClosing(false)
      if (addWinner) {
        // The server wrote the stop: pull it and refresh warnings and times.
        // The close succeeded either way; a failed sync is retried by the engine.
        try {
          await syncEngine.syncNow()
        } catch {
          // ignore
        } finally {
          void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey })
          void client.invalidateQueries({ queryKey: scheduleKeys(tripId) })
        }
      }
    },
    onError: () => void client.invalidateQueries({ queryKey: pollsKey(tripId) }),
  })

  const labelId = `poll-${poll.id}`
  const mustPick = addWinner && tie && !effectivePick
  return (
    <section className="poll-card" aria-labelledby={labelId}>
      <div className="poll-card__head">
        <h3 id={labelId} className="poll-card__question">
          {poll.question}
        </h3>
        {!open && <span className="poll-card__state">Closed</span>}
      </div>
      <div className="poll-card__options" role="group" aria-label={poll.question}>
        {poll.options.map((o) => (
          <button
            key={o.id}
            type="button"
            className="poll-option"
            aria-pressed={poll.my_vote_option_id === o.id}
            disabled={!open || !online || vote.isPending}
            onClick={() => vote.mutate(o.id)}
          >
            <span className="poll-option__name">{o.place.name}</span>
            <span className="poll-option__count" aria-label={`${o.votes} ${o.votes === 1 ? 'vote' : 'votes'}`}>
              {o.votes}
            </span>
          </button>
        ))}
      </div>
      {vote.isError && (
        <p role="alert" className="day-sheet__notice">
          {errorText(vote.error)}
        </p>
      )}
      {open && !online && <p className="day-sheet__hint">Voting needs a connection. Showing the last counts.</p>}

      {open && canEdit && !closing && (
        <button type="button" className="day-sheet__secondary" disabled={!online} onClick={() => setClosing(true)}>
          Close vote
        </button>
      )}
      {open && canEdit && closing && (
        <div className="poll-card__close">
          {dayId !== null && (
            <label className="poll-card__check">
              <input type="checkbox" checked={addWinner} onChange={(e) => setAddWinner(e.target.checked)} />
              <span>Add the winner to {dayLabel}</span>
            </label>
          )}
          {addWinner && !tie && poll.total_votes > 0 && (
            <p className="day-sheet__hint">{top[0].place.name} wins with {top[0].votes} {top[0].votes === 1 ? 'vote' : 'votes'}.</p>
          )}
          {addWinner && tie && (
            <fieldset className="poll-card__tie">
              <legend className="poll-card__legend">
                {poll.total_votes === 0 ? 'No votes yet. Pick the winner' : 'Tie. Pick the winner'}
              </legend>
              {top.map((o) => (
                <label key={o.id} className="poll-card__check">
                  <input type="radio" name={`win-${poll.id}`} checked={effectivePick === o.id} onChange={() => setPicked(o.id)} />
                  <span>{o.place.name}</span>
                </label>
              ))}
            </fieldset>
          )}
          {close.isError && (
            <p role="alert" className="day-sheet__notice">
              {errorText(close.error)}
            </p>
          )}
          <div className="poll-card__actions">
            <button
              type="button"
              className="day-sheet__primary"
              disabled={!online || close.isPending || mustPick}
              onClick={() => close.mutate()}
            >
              {addWinner ? `Close and add to ${dayLabel}` : 'Close without adding'}
            </button>
            <button type="button" className="day-sheet__text-button" onClick={() => setClosing(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {canEdit && (
        <button type="button" className="day-sheet__text-button" disabled={!online} onClick={() => setConfirmDelete(true)}>
          Delete vote
        </button>
      )}
      {canEdit && confirmDelete && (
        <ConfirmDialog
          title="Delete this vote?"
          message="The question and all votes are removed for everyone."
          confirmLabel="Delete"
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false)
            remove.mutate()
          }}
        />
      )}
      {remove.isError && (
        <p role="alert" className="day-sheet__notice">
          {errorText(remove.error)}
        </p>
      )}
    </section>
  )
}
