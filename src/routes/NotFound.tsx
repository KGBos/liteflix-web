import { Link, useLocation } from 'react-router-dom'
import { pageTitle } from '../lib/pageTitle'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import './notFound.css'

function Digit() {
  return <span className="not-found-frame not-found-digit">4</span>
}

/** An address that matches no screen: a strip of film whose middle frame never got shot. */
export function NotFound() {
  const { pathname } = useLocation()
  useDocumentTitle(pageTitle('Page not found'))

  return (
    <div className="not-found relative flex min-h-dvh flex-col items-center justify-center overflow-hidden px-6 py-24 text-center">
      <div className="not-found-beam" aria-hidden="true" />

      {/* The heading says it in words, so the strip is only a picture. */}
      <div className="not-found-strip on-media" aria-hidden="true">
        <Digit />
        <span className="not-found-frame">
          <span className="not-found-leader" />
        </span>
        <Digit />
      </div>

      <h1 className="relative mt-10 text-3xl font-bold sm:text-4xl">This scene got cut</h1>
      <p className="relative mt-3 max-w-md text-balance text-white/65">
        There’s no page at{' '}
        <span className="font-medium break-all text-white">{pathname}</span>. Check the address, or
        pick something else to watch.
      </p>

      <div className="relative mt-8 flex flex-wrap justify-center gap-3">
        <Link
          to="/"
          className="rounded border border-transparent bg-white px-6 py-2.5 text-sm font-semibold text-ink transition hover:bg-white/85"
        >
          Go home
        </Link>
        <Link
          to="/search"
          className="rounded border border-white/25 px-6 py-2.5 text-sm font-semibold transition hover:border-white/50"
        >
          Search
        </Link>
      </div>
    </div>
  )
}
