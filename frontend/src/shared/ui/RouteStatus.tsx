import { useEffect } from 'react'
import { Link } from '@tanstack/react-router'
import './routeStatus.css'

function StatusPage({ title, text, children }: { title: string; text: string; children?: React.ReactNode }) {
  return (
    <section className="route-status" role="alert">
      <h1 className="route-status__title">{title}</h1>
      <p className="route-status__text">{text}</p>
      <div className="route-status__actions">
        {children}
        <Link to="/" className="route-status__link">
          Back to your trips
        </Link>
      </div>
    </section>
  )
}

/** Shown for any path no route matches. */
export function NotFound() {
  return <StatusPage title="Page not found" text="This page does not exist, or the link is out of date." />
}

/** Shown when a route throws while rendering or loading. The details only go to the console. */
export function RouteError({ error, reset }: { error: unknown; reset: () => void }) {
  useEffect(() => {
    console.error(error)
  }, [error])
  return (
    <StatusPage title="Something went wrong" text="This screen could not be shown. You can try again or go back.">
      <button type="button" className="route-status__button" onClick={reset}>
        Try again
      </button>
    </StatusPage>
  )
}
