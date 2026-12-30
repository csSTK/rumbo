import { Component, lazy, Suspense, useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import './map-unavailable.css'

type TripMapProps = ComponentProps<typeof import('./TripMap').default>

/** Catches a failed chunk import so it never reaches the router's error boundary. */
interface BoundaryProps {
  onError: (error: unknown) => void
  children: ReactNode
}

class ChunkBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    console.error('Map failed to load', error)
    this.props.onError(error)
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

/**
 * The lazy map chunk with a fallback: when it cannot be loaded a quiet status text takes the map's place
 * (behind the page, centred in the area `inset` leaves uncovered) and the import is retried when the browser
 * goes online or the page becomes visible again. A rejected React.lazy is cached, so every retry builds a
 * fresh lazy component.
 */
export default function LazyTripMap(props: TripMapProps) {
  const { t } = useTranslation('common')
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const LazyMap = useMemo(() => lazy(() => import('./TripMap')), [attempt]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!failed) return
    const retry = () => {
      setFailed(false)
      setAttempt((n) => n + 1)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') retry()
    }
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [failed])

  if (failed) {
    return (
      <div className="map-unavailable" role="status" style={{ paddingLeft: props.inset?.left ?? 0, paddingBottom: props.inset?.bottom ?? 0 }}>
        <p>{t('mapUnavailable.text')}</p>
      </div>
    )
  }
  return (
    <ChunkBoundary key={attempt} onError={() => setFailed(true)}>
      <Suspense fallback={null}>
        <LazyMap {...props} />
      </Suspense>
    </ChunkBoundary>
  )
}
