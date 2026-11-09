// Decides from the Playwright CLI arguments whether the `pwa` project can run, so a focused
// run (`--project=chromium`, `pnpm e2e e2e/home.spec.ts`) skips `pnpm build` + `vite preview`.
const VALUE_FLAGS = new Set([
  '-g',
  '--grep',
  '--grep-invert',
  '-j',
  '--workers',
  '-c',
  '--config',
  '--reporter',
  '--retries',
  '--timeout',
  '--repeat-each',
  '--max-failures',
  '--output',
  '--shard',
  '--tsconfig',
  '--trace',
  '--ui-host',
  '--ui-port',
])

export function needsPreview(argv: string[], pwaSpecs: string[]): boolean {
  const testAt = argv.indexOf('test')
  if (testAt === -1) return true
  const args = argv.slice(testAt + 1)
  const projects: string[] = []
  const filters: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--project' || arg === '-p') {
      projects.push(args[++i] ?? '')
    } else if (arg.startsWith('--project=')) {
      projects.push(arg.slice('--project='.length))
    } else if (VALUE_FLAGS.has(arg)) {
      i++
    } else if (!arg.startsWith('-')) {
      filters.push(arg)
    }
  }
  const mayBePwa = (name: string) => {
    const lower = name.toLowerCase()
    if (!lower.includes('*')) return lower === 'pwa'
    try {
      return new RegExp(`^${lower.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test('pwa')
    } catch {
      return true
    }
  }
  if (projects.length > 0 && !projects.some(mayBePwa)) return false
  if (filters.length === 0) return true
  return filters.some((filter) => {
    try {
      const re = new RegExp(filter.replace(/:\d+(:\d+)?$/, ''))
      return pwaSpecs.some((spec) => re.test(spec) || re.test(`e2e/${spec}`))
    } catch {
      return true
    }
  })
}
