import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { authenticate } from '../lib/api'
import { useAuth } from '../lib/auth'
import { connectJellyseerr } from '../lib/jellyseerrConnect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { takeSessionExpiredNotice } from '../lib/sessionExpiry'

function resolveServer(): string {
  const configured = (import.meta.env.VITE_JELLYFIN_SERVER ?? '').trim()
  if (configured) return configured
  return `${window.location.origin}/jf`
}

export function Login() {
  const { signIn } = useAuth()
  const queryClient = useQueryClient()
  useDocumentTitle('Sign in')

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sessionEnded] = useState(() => takeSessionExpiredNotice())

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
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
      signIn(session, null)
    } catch {
      // Generic message to prevent username enumeration or backend leaking.
      setError('Invalid credentials')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="relative flex min-h-dvh items-center justify-center overflow-x-hidden px-5 py-8"
      style={{
        background:
          'radial-gradient(720px 360px at 50% 54%, rgba(0,102,255,0.24), transparent 65%), radial-gradient(960px 560px at 50% 34%, rgba(6,36,98,0.26), transparent 68%), radial-gradient(1280px 800px at 50% 50%, #050a16 0%, #020306 72%)',
        backgroundAttachment: 'fixed',
      }}
    >
      <div
        className="pointer-events-none fixed inset-0"
        style={{
          backgroundImage:
            'radial-gradient(rgba(74,158,255,0.08) 1px, transparent 1px)',
          backgroundSize: '30px 30px',
          maskImage:
            'radial-gradient(ellipse at 50% 52%, rgba(0,0,0,0.9), transparent 68%)',
          WebkitMaskImage:
            'radial-gradient(ellipse at 50% 52%, rgba(0,0,0,0.9), transparent 68%)',
        }}
      />

      <main
        className="relative z-10 w-full max-w-[364px] rounded-[14px] px-7 pb-7 pt-9 sm:px-7"
        style={{
          background: 'rgba(7, 11, 20, 0.78)',
          backdropFilter: 'blur(22px)',
          WebkitBackdropFilter: 'blur(22px)',
          border: '1px solid rgba(56, 152, 255, 0.16)',
          boxShadow:
            '0 28px 72px rgba(0,0,0,0.85), 0 0 48px rgba(0,96,255,0.14), inset 0 1px 0 rgba(120,198,255,0.16)',
        }}
      >
        {/* Glowing blue horizon flare along bottom card edge */}
        <div
          className="pointer-events-none absolute -bottom-px left-[16%] right-[16%] h-px"
          style={{
            background:
              'linear-gradient(90deg, transparent, rgba(56,182,255,0.9), transparent)',
            boxShadow: '0 0 18px 2px rgba(13,110,253,0.55)',
          }}
        />

        <div className="mb-7 flex flex-col items-center" aria-hidden="true">
          <div
            className="grid size-[56px] select-none place-items-center rounded-[14px]"
            style={{
              background:
                'linear-gradient(160deg, rgba(13,110,253,0.22), rgba(4,14,38,0.92))',
              border: '1px solid rgba(72,174,255,0.48)',
              boxShadow:
                '0 0 28px rgba(13,110,253,0.34), inset 0 1px 0 rgba(160,222,255,0.4)',
            }}
          >
            <svg viewBox="0 0 64 64" className="size-10">
              <defs>
                <linearGradient id="lfMarkGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#5bfbff" />
                  <stop offset="28%" stopColor="#0d6efd" />
                  <stop offset="75%" stopColor="#002b8f" />
                  <stop offset="100%" stopColor="#16aaff" />
                </linearGradient>
                <filter id="lfMarkGlow" x="-30%" y="-30%" width="160%" height="160%">
                  <feGaussianBlur stdDeviation="2.2" result="b" />
                  <feMerge>
                    <feMergeNode in="b" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              <path
                d="M19 10H31V42L47 40V51Q33 52 19 54Z"
                fill="url(#lfMarkGrad)"
                stroke="#42edff"
                strokeWidth="1.5"
                strokeLinejoin="round"
                filter="url(#lfMarkGlow)"
              />
            </svg>
          </div>
          <div
            className="mt-3 h-px w-[140px]"
            style={{
              background:
                'linear-gradient(90deg, transparent, rgba(56,182,255,0.95) 50%, transparent)',
              boxShadow:
                '0 0 12px 1px rgba(13,110,253,0.85), 0 0 28px 3px rgba(0,88,255,0.45)',
            }}
          />
        </div>

        <form onSubmit={submit} className="space-y-3.5" autoComplete="on" noValidate>
          <div>
            <label
              htmlFor="lf-user"
              className="mb-1.5 block text-[11px] font-medium uppercase tracking-[0.07em]"
              style={{ color: '#7c8da8' }}
            >
              Username
            </label>
            <input
              id="lf-user"
              name="username"
              type="text"
              autoComplete="username"
              autoFocus
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="min-h-[44px] w-full rounded-lg border px-3.5 py-2.5 text-base outline-none transition focus:border-[#38b6ff]/65 focus:shadow-[0_0_0_3px_rgba(13,110,253,0.22)]"
              style={{
                background: 'rgba(4, 7, 14, 0.78)',
                borderColor: 'rgba(100, 150, 220, 0.16)',
                color: '#eef4ff',
              }}
            />
          </div>

          <div>
            <label
              htmlFor="lf-pass"
              className="mb-1.5 block text-[11px] font-medium uppercase tracking-[0.07em]"
              style={{ color: '#7c8da8' }}
            >
              Password
            </label>
            <div className="relative">
              <input
                id="lf-pass"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="min-h-[44px] w-full rounded-lg border py-2.5 pl-3.5 pr-16 text-base outline-none transition focus:border-[#38b6ff]/65 focus:shadow-[0_0_0_3px_rgba(13,110,253,0.22)]"
                style={{
                  background: 'rgba(4, 7, 14, 0.78)',
                  borderColor: 'rgba(100, 150, 220, 0.16)',
                  color: '#eef4ff',
                }}
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-1 top-1/2 -translate-y-1/2 rounded px-2.5 py-2 text-[11px] uppercase tracking-[0.04em] transition hover:text-[#cfe6ff]"
                style={{ color: '#7c8da8' }}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={busy}
            className="mt-2 min-h-[46px] w-full rounded-lg px-4 py-3 text-[15px] font-semibold tracking-[0.03em] text-[#f4f9ff] transition hover:brightness-110 active:translate-y-px disabled:cursor-wait disabled:opacity-60"
            style={{
              background: 'linear-gradient(180deg, #1677ff 0%, #0747a6 100%)',
              border: '1px solid rgba(104,192,255,0.45)',
              boxShadow:
                '0 8px 26px rgba(0,96,255,0.36), inset 0 1px 0 rgba(180,226,255,0.38)',
            }}
          >
            {busy ? 'Signing in…' : 'Sign in'}
          </button>

          <div
            role="alert"
            aria-live="polite"
            className="min-h-[18px] pt-1 text-center text-[13px]"
            style={{ color: '#ff8594' }}
          >
            {error ?? (sessionEnded ? 'Session expired. Please sign in again.' : '')}
          </div>
        </form>
      </main>
    </div>
  )
}
