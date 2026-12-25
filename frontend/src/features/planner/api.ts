import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'

export type RunStatus = 'running' | 'proposed' | 'applied' | 'discarded' | 'failed'

export type PlaceCheckReason = 'too_far' | 'name_mismatch'

/** Another geocoder result for a flagged place (`place_id` is its stored place row). */
export interface PlaceAlternative {
  place_id: string
  name: string
  longitude: number
  latitude: number
  country: string
}

/** Set on a place the plausibility check flagged; apply is not blocked by it. */
export interface PlaceCheckFields {
  check_place?: PlaceCheckReason | null
  alternatives?: PlaceAlternative[]
}

export interface DraftStop extends PlaceCheckFields {
  name: string
  place_id: string | null
  unresolved: boolean
  longitude?: number | null
  latitude?: number | null
  kind: string
  duration_minutes: number | null
  reason: string
  /** Reflow only: the live stop this entry keeps; live stops no entry keeps are removed on apply. */
  kept_stop_id?: string | null
}

export interface DraftDay {
  title: string | null
  notes: string | null
  stops: DraftStop[]
}

/** A lodging on nights `first_night`..`last_night` (0-based, inclusive) of its stay. */
export interface DraftLodging extends PlaceCheckFields {
  name: string
  place_id: string
  longitude?: number | null
  latitude?: number | null
  first_night: number
  last_night: number
}

/** A base of consecutive days at one place; days belong to the stays in order. */
export interface DraftStay extends PlaceCheckFields {
  name: string
  place_id: string | null
  unresolved: boolean
  longitude?: number | null
  latitude?: number | null
  nights: number
  lodgings?: DraftLodging[]
}

export interface DraftIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  params?: Record<string, string | number>
  day_index: number | null
  stop_index: number | null
}

export interface DraftProposal {
  /** Reflow proposals only: the day they replace. */
  day_id?: string
  days: DraftDay[]
  /** Optional: when present, a stay's days are applied together (Apply all only). */
  stays?: DraftStay[]
  assumptions: string[]
  issues: DraftIssue[]
}

export interface PlannerRun {
  id: string
  trip_id: string
  kind: 'draft' | 'feasibility' | 'reflow' | 'import'
  /** The day a reflow run fixes; null for other kinds. */
  day_id: string | null
  status: RunStatus
  prompt: string
  proposal: DraftProposal | null
  model: string | null
  error: string | null
  error_code: string | null
  applied_days: number[]
  created_at: string
  updated_at: string
}

/** One change of a feasibility fix proposal (an existing stop; `day_label` is where a move goes). */
export interface FixOp {
  op: 'move' | 'remove'
  stop_id: string
  stop_name: string
  day_id: string | null
  day_label: string | null
  position: number | null
}

/** The proposal of a `feasibility` run (kind-specific; ProposalView only handles drafts/reflows). */
export interface FixProposal {
  code: string
  message: string
  ops: FixOp[]
}

export const createDraft = (tripId: string, prompt: string) =>
  apiFetch<PlannerRun>(`/trips/${tripId}/planner-runs`, {
    method: 'POST',
    body: JSON.stringify({ kind: 'draft', prompt }),
  })

export const applyRun = (tripId: string, runId: string, days?: number[]) =>
  apiFetch<PlannerRun>(`/trips/${tripId}/planner-runs/${runId}/apply`, {
    method: 'POST',
    body: JSON.stringify(days ? { days } : {}),
  })

export const discardRun = (tripId: string, runId: string) =>
  apiFetch<PlannerRun>(`/trips/${tripId}/planner-runs/${runId}/discard`, { method: 'POST' })

/** Milliseconds between polls while a run is running: starts at 2 s, backs off to 10 s. */
export function pollDelay(polls: number): number {
  return Math.min(2000 + polls * 1000, 10_000)
}

export const runsQuery = (tripId: string) =>
  queryOptions({
    queryKey: ['planner-runs', tripId],
    queryFn: () => apiFetch<PlannerRun[]>(`/trips/${tripId}/planner-runs`),
    // Poll only while a draft or reflow is running (the only kinds with a pipeline); a stopped
    // run, or a kind nothing runs, never changes by itself.
    refetchInterval: (query) =>
      query.state.data?.some((r) => r.status === 'running' && r.kind !== 'feasibility') ? pollDelay(query.state.dataUpdateCount) : false,
  })

/** Runs that still need the user's attention (in progress or waiting for a decision). */
export const isOpenRun = (r: PlannerRun) => r.kind !== 'feasibility' && (r.status === 'running' || r.status === 'proposed' || r.status === 'failed')

export const createReflow = (tripId: string, dayId: string) =>
  apiFetch<PlannerRun>(`/trips/${tripId}/planner-runs`, {
    method: 'POST',
    body: JSON.stringify({ kind: 'reflow', day_id: dayId }),
  })

/** Asks for a suggested fix of one current warning; the result is a `proposed` run, nothing is written. */
export const suggestFix = (tripId: string, issue: { code: string; day_id: string | null; stop_id: string | null }) =>
  apiFetch<PlannerRun>(`/trips/${tripId}/feasibility/fix`, {
    method: 'POST',
    body: JSON.stringify({ code: issue.code, day_id: issue.day_id, stop_id: issue.stop_id }),
  })

/** The flagged item to re-pick: a stop (day + stop), a stay, or a lodging (stay + lodging). */
export type PickTarget = { day_index: number; stop_index: number } | { stay_index: number; lodging_index?: number }

/** Re-picks a flagged place from its stored alternatives; changes only the proposal. */
export const pickPlace = (tripId: string, runId: string, target: PickTarget, placeId: string) =>
  apiFetch<PlannerRun>(`/trips/${tripId}/planner-runs/${runId}/pick-place`, {
    method: 'PATCH',
    body: JSON.stringify({ ...target, place_id: placeId }),
  })

/** Limits the server enforces for an import (planner/file_text.py, planner/importer.py). */
export const IMPORT_MAX_FILE_BYTES = 4 * 1024 * 1024
export const IMPORT_MAX_TEXT_CHARS = 60_000
export const IMPORT_FILE_ACCEPT = '.txt,.md,.markdown,.pdf'

/** Starts an import run from pasted text; the result is a `running` run like a draft. */
export const importText = (tripId: string, text: string) =>
  apiFetch<PlannerRun>(`/trips/${tripId}/planner-runs/import`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  })

/** Starts an import run from one .txt, .md or PDF file (multipart `file`). */
export function importFile(tripId: string, file: File) {
  const body = new FormData()
  body.append('file', file)
  return apiFetch<PlannerRun>(`/trips/${tripId}/planner-runs/import`, { method: 'POST', body })
}
