import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { BackChevron } from './BackControl'

const src = (path: string) => readFileSync(join(__dirname, '..', '..', path), 'utf8')

describe('BackControl', () => {
  it('draws one decorative chevron', () => {
    const { container } = render(<BackChevron />)
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('owns the back-control rules and the other stylesheets carry none', () => {
    const css = src('shared/ui/backControl.css')
    expect(css).toContain('.back-control:focus-visible')
    expect(css).toContain('.back-control:active')
    expect(css).toContain('var(--size-touch)')
    expect(src('features/settings/settings.css')).not.toMatch(/settings__back/)
    expect(src('features/assistant/chat.css')).not.toMatch(/chat__back/)
  })

  it('loads the style from the shared component, so no page relies on SettingsPage being imported', () => {
    expect(src('shared/ui/BackControl.tsx')).toContain("import './backControl.css'")
    expect(src('app/RouteLinks.tsx')).toContain("from '../shared/ui/BackControl'")
    expect(src('features/assistant/ChatSheet.tsx')).toContain("from '../../shared/ui/BackControl'")
  })

  it('has no placement prop or bottom variant left', () => {
    expect(src('app/RouteLinks.tsx')).not.toMatch(/placement/)
  })
})
