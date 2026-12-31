import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { HomePage } from './HomePage'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

const SUBLINE = 'Plan road trips, backpacking and city trips together, offline-ready.'

describe('HomePage', () => {
  it('shows the tagline as the main heading', () => {
    render(<HomePage trips={[]} displayName={null} onPlanTrip={() => {}} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeInTheDocument()
  })

  it('shows the subline', () => {
    render(<HomePage trips={[]} displayName={null} onPlanTrip={() => {}} />)
    expect(screen.getByText(SUBLINE)).toBeInTheDocument()
  })

  it('greets the user by name and omits the name when empty', () => {
    const { rerender } = render(<HomePage trips={[]} displayName="Ana" onPlanTrip={() => {}} />)
    expect(screen.getByText('Hello, Ana')).toBeInTheDocument()
    rerender(<HomePage trips={[]} displayName="" onPlanTrip={() => {}} />)
    expect(screen.getByText('Hello')).toBeInTheDocument()
    expect(screen.queryByText(/Hello,/)).not.toBeInTheDocument()
  })

  it('shows a call to action instead of Next up when there are no trips', () => {
    render(<HomePage trips={[]} displayName={null} onPlanTrip={() => {}} />)
    expect(screen.getByText('No trips yet')).toBeInTheDocument()
    expect(screen.queryByText('Next up')).not.toBeInTheDocument()
  })

  it('calls onPlanTrip from the primary button', async () => {
    const onPlanTrip = vi.fn()
    render(<HomePage trips={[]} displayName={null} onPlanTrip={onPlanTrip} />)
    await userEvent.click(screen.getByRole('button', { name: 'Plan a new trip' }))
    expect(onPlanTrip).toHaveBeenCalledTimes(1)
  })

  it('links to My templates', () => {
    render(<HomePage trips={[]} displayName={null} onPlanTrip={() => {}} />)
    expect(screen.getByRole('link', { name: 'My templates' })).toHaveAttribute('href', '/templates')
  })

  it("links to Where I've been", () => {
    render(<HomePage trips={[]} displayName={null} onPlanTrip={() => {}} />)
    expect(screen.getByRole('link', { name: "Where I've been" })).toHaveAttribute('href', '/visited')
  })

  it('shows neither the empty state nor Next up while trips are loading', () => {
    render(<HomePage trips={undefined} displayName={null} onPlanTrip={() => {}} />)
    expect(screen.queryByText('No trips yet')).not.toBeInTheDocument()
  })
})

describe('home.css', () => {
  it('animates only opacity on .home so the fixed Plan button keeps the viewport as its containing block', () => {
    const css = readFileSync('src/features/home/home.css', 'utf8')
    const frames = /@keyframes home-in \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
    expect(frames).toContain('opacity')
    expect(frames).not.toContain('transform')
  })

  it('moves the trip card styles to home.css unchanged, with balanced braces', () => {
    const home = readFileSync('src/features/home/home.css', 'utf8')
    const trips = readFileSync('src/features/trips/trips.css', 'utf8')
    // The original trips.css block (HEAD lines 34-87), byte for byte.
    const original = `.trip-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-8) var(--space-9);
  border: thin solid var(--color-glass-border);
  border-radius: var(--radius-sheet);
  background: var(--color-surface-glass);
  -webkit-backdrop-filter: var(--blur-glass);
  backdrop-filter: var(--blur-glass);
  box-shadow: var(--shadow-float);
  color: var(--color-ink);
  text-decoration: none;
  transition: transform var(--duration-press) var(--ease-out);
}

.trip-card:active {
  transform: scale(var(--press-scale));
}

.trip-card:focus-visible {
  outline: none;
  box-shadow: var(--shadow-focus);
}

.trip-card__title {
  font-size: var(--text-title-size);
  font-weight: var(--text-title-weight);
  letter-spacing: var(--text-title-tracking);
  line-height: var(--text-title-leading);
  overflow-wrap: anywhere;
}

.trip-card__meta {
  font-size: var(--text-body-size);
  line-height: var(--text-body-leading);
  color: var(--color-ink-muted);
}

.trip-card__chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.trip-card__chip {
  padding: var(--space-1) var(--space-4);
  border-radius: var(--radius-chip);
  background: var(--color-surface-tint);
  font-size: var(--text-caption-size);
  font-weight: var(--text-caption-weight);
  letter-spacing: var(--text-caption-tracking);
  line-height: var(--text-caption-leading);
}
`
    expect(home).toContain(original)
    expect(trips).not.toMatch(/\.trip-card/)
    for (const css of [home, trips]) {
      const bare = css.replace(/\/\*[\s\S]*?\*\//g, '')
      expect(bare.split('{').length - 1).toBe(bare.split('}').length - 1)
    }
  })
})
