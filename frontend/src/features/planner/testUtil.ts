import type { PlannerRun } from './api'

export const TRIP = 't1'

export function run(over: Partial<PlannerRun> = {}): PlannerRun {
  return {
    id: 'r1',
    trip_id: TRIP,
    kind: 'draft',
    day_id: null,
    status: 'proposed',
    prompt: '3 days Portugal',
    proposal: {
      days: [
        {
          title: 'Lisbon to Sintra',
          notes: null,
          stops: [
            { name: 'Lisbon', place_id: 'pl-lisbon', unresolved: false, longitude: -9.14, latitude: 38.72, kind: 'sight', duration_minutes: 120, reason: 'Start of the trip' },
            { name: 'Sintra', place_id: 'pl-sintra', unresolved: false, longitude: -9.38, latitude: 38.8, kind: 'sleep', duration_minutes: null, reason: 'Palaces' },
          ],
        },
        {
          title: 'Sintra to Porto',
          notes: null,
          stops: [{ name: 'Secret beach', place_id: null, unresolved: true, longitude: null, latitude: null, kind: 'sight', duration_minutes: 60, reason: 'Quiet' }],
        },
      ],
      assumptions: ['Assumed campsites over wild camping'],
      issues: [
        { severity: 'error', code: 'drive_time_exceeded', message: 'Day 2 drives 6 h', day_index: 1, stop_index: null },
        { severity: 'warning', code: 'closed', message: 'Sintra may be closed', day_index: 0, stop_index: 1 },
        { severity: 'warning', code: 'budget', message: 'Trip is tight on budget', day_index: null, stop_index: null },
      ],
    },
    model: 'm',
    error: null,
    error_code: null,
    applied_days: [],
    created_at: '2026-11-09T10:00:00Z',
    updated_at: '2026-11-09T10:00:00Z',
    ...over,
  }
}
