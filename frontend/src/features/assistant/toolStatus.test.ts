import { readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import de from '../../locales/de/assistant.json'
import en from '../../locales/en/assistant.json'
import es from '../../locales/es/assistant.json'
import fr from '../../locales/fr/assistant.json'
import { toolStatusKey } from './toolStatus'

// The chat tools are defined on the server (`Tool("name", ...)` in tools/*.py). Their names are
// read from every tools module here, so a new tool in any module cannot ship without a status phrase.
// Vitest runs from frontend/, so the glob is relative to that. The same glob is listed in the ci.yml
// frontend filter (fsBackendPaths in scripts/fsTests.mjs reads it).
const TOOLS_GLOB = '../backend/src/rumbo/assistant/tools/*.py'
const TOOLS_DIR = join(process.cwd(), dirname(TOOLS_GLOB))

function toolModules(): string[] {
  return readdirSync(TOOLS_DIR)
    .filter((file) => file.endsWith('.py') && file !== '__init__.py')
    .sort()
    .map((file) => join(TOOLS_DIR, file))
}

function backendToolNames(): string[] {
  const names = toolModules().flatMap((file) => {
    const source = readFileSync(file, 'utf8')
    // A tool name is a string literal, or a module constant (`TOOL_NAME = "search_travel"`).
    return [...source.matchAll(/^ {4}Tool\(\s*(?:"([a-z_]+)"|([A-Z_]+),)/gm)].flatMap((m) => {
      if (m[1]) return [m[1]]
      const constant = new RegExp(`^${m[2]} = "([a-z_]+)"`, 'm').exec(source)
      return constant ? [constant[1]] : []
    })
  })
  return [...new Set(names)]
}

describe('tool modules', () => {
  it('reads every tools module in the folder, including base and registry', () => {
    expect(toolModules().map((file) => basename(file))).toEqual(
      expect.arrayContaining(['base.py', 'bookings.py', 'budget.py', 'proposals.py', 'read.py', 'registry.py', 'weather.py']),
    )
  })
})

describe('tool status phrases', () => {
  const names = backendToolNames()

  it('finds the chat tools in the backend', () => {
    expect(names).toEqual(
      expect.arrayContaining(['get_trip', 'search_places', 'search_nearby', 'get_route_leg', 'get_budget_summary', 'propose_changes', 'search_travel']),
    )
  })

  it.each(names)('has an en, de, es and fr phrase for %s', (name) => {
    const key = toolStatusKey(name)
    expect(key).toBe(`tool.${name}`)
    for (const catalog of [en.tool, de.tool, es.tool, fr.tool] as Record<string, string>[]) {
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
