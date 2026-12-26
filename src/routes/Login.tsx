import { useLayoutEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { authenticate, loginError } from '../lib/api'
import { useAuth } from '../lib/auth'
import { connectJellyseerr } from '../lib/jellyseerrConnect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { takeSessionExpiredNotice } from '../lib/sessionExpiry'
import { useSiteLinks } from '../lib/useSiteLinks'

import './login.css'

function resolveServer(): string {
  const configured = (import.meta.env.VITE_JELLYFIN_SERVER ?? '').trim()
  if (import.meta.env.DEV && configured) return configured
  return `${window.location.origin}/jf`
}

export function Login({ onSuccess }: { onSuccess: (origin: DOMRect) => void }) {
  const mark = useRef<HTMLDivElement>(null)
  const [recover, setRecover] = useState(false)
  const [copied, setCopied] = useState(false)
  const { signIn } = useAuth()
  const queryClient = useQueryClient()
  const { inviteUrl } = useSiteLinks()
  useDocumentTitle('Sign in')

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sessionEnded] = useState(() => takeSessionExpiredNotice())

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (!username.trim() || !password) {
      setError('Invalid credentials')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const server = resolveServer()
      const session = await authenticate(server, username.trim(), password)
      void connectJellyseerr(username.trim(), password, queryClient)
      const origin = mark.current?.getBoundingClientRect()
      signIn(session, null)
      if (origin) onSuccess(origin)
    } catch (err) {
      setError(loginError(err))
    } finally {
      setBusy(false)
    }
  }

  const message = 'Hi, I’m having trouble signing in. Could you help me reset my password?'

  return (
    <div className="lf-login">
      <main>
        <div ref={mark} className="lf-mark" aria-hidden="true" />
        {recover ? (
          <section>
            <h1>Forgot password?</h1>
            <p>Reply privately to the person who invited you. Never share a password or sign-in code.</p>
            <blockquote>{message}</blockquote>
            {navigator.clipboard && (
              <button className="lf-primary" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(message)
                  setCopied(true)
                } catch {
                  setError('Select the message above and copy it manually.')
                }
              }}>
                {copied ? 'Copied' : 'Copy message'}
              </button>
            )}
            <button autoFocus onClick={() => { setRecover(false); setError(null) }}>Back to sign in</button>
          </section>
        ) : (
          <form onSubmit={submit} autoComplete="on" noValidate>
            <h1 className="sr-only">Sign in</h1>
            <label htmlFor="lf-user">Username</label>
            <input id="lf-user" name="username" autoComplete="username" autoFocus required
              value={username} onChange={e => setUsername(e.target.value)} />
            <label htmlFor="lf-pass">Password</label>
            <div className="lf-password">
              <input id="lf-pass" name="password" type={showPassword ? 'text' : 'password'}
                autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />
              <button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword(v => !v)}>
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
            <button className="lf-primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
            <button type="button" disabled={busy} onClick={() => {
              setError(null)
              setCopied(false)
              setShowPassword(false)
              setRecover(true)
            }}>Forgot password?</button>
            {inviteUrl && <a href={inviteUrl}>I have an invite code</a>}
          </form>
        )}
        <div role="alert">{error ?? (!recover && sessionEnded ? 'Session expired. Please sign in again.' : '')}</div>
      </main>
    </div>
  )
}

// The session is already active. The destination loads behind the reveal.
export function LoginReveal({ origin }: { origin: DOMRect }) {
  const logo = useRef<HTMLImageElement>(null)
  useLayoutEffect(() => {
    const image = logo.current
    if (!image?.animate) return
    const target = image.getBoundingClientRect()
    // Anchor the transform to the first letter in the 1028 × 356 SVG.
    const scale = target.width / 1028
    const x = origin.left - target.left - 45.5 * scale
    const y = origin.top - target.top - 46 * scale
    const start = 'translate(' + x + 'px,' + y + 'px) scale(' + origin.width / (114 * scale) + ')'
    const zoom = image.animate([{ transform: start }, { transform: 'none' }],
      { duration: 850, easing: 'cubic-bezier(.35,0,.18,1)' })
    return () => zoom.cancel()
  }, [origin])

  return (
    <div className="lf-reveal" aria-hidden="true">
      <img ref={logo} src="/liteflix-logo.svg?v=royal" alt="" width="1028" height="356" />
    </div>
  )
}
