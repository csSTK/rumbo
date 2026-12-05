import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import de from '../../locales/de/assistant.json'
import en from '../../locales/en/assistant.json'
import { toolStatusKey } from './toolStatus'

// The chat tools are defined on the server (`Tool("name", ...)` in tools/*.py). Their names are
// read from the source here, so a new tool cannot ship without a status phrase.
// Vitest runs from frontend/, so the paths are relative to that.
const FILES = [
  join(process.cwd(), '../backend/src/rumbo/assistant/tools/read.py'),
  join(process.cwd(), '../backend/src/rumbo/assistant/tools/budget.py'),
  join(process.cwd(), '../backend/src/rumbo/assistant/tools/weather.py'),
  join(process.cwd(), '../backend/src/rumbo/assistant/tools/bookings.py'),
  join(process.cwd(), '../backend/src/rumbo/assistant/tools/proposals.py'),
]

function backendToolNames(): string[] {
  const names = FILES.flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/^ {4}Tool\(\s*"([a-z_]+)"/gm)].map((m) => m[1]),
  )
  return [...new Set(names)]
}

describe('tool status phrases', () => {
  const names = backendToolNames()

  it('finds the chat tools in the backend', () => {
    expect(names).toEqual(
      expect.arrayContaining(['get_trip', 'search_places', 'get_route_leg', 'get_budget_summary', 'propose_changes']),
    )
  })

  it.each(names)('has an en and de phrase for %s', (name) => {
    const key = toolStatusKey(name)
    expect(key).toBe(`tool.${name}`)
    for (const catalog of [en.tool, de.tool] as Record<string, string>[]) {
      const text = catalog[name]
      expect(text, `phrase for ${name}`).toEqual(expect.any(String))
      expect(text.trim()).not.toBe('')
      expect(text).not.toContain(name)
    }
  })

  it('falls back to the generic phrase for an unknown tool', () => {
    expect(toolStatusKey('brand_new_tool')).toBe('tool.fallback')
  })

  it('uses du-form German', () => {
    for (const text of Object.values(de.tool)) expect(text).not.toMatch(/\b(Sie|Ihnen|Ihr|Ihre)\b/)
  })
})
