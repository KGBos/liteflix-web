import { useState } from 'react'
import { ApiError } from '../lib/api'
import { useApi } from '../lib/auth'

const MIN_LENGTH = 8
const FIELD =
  'w-full rounded border border-white/15 bg-black/40 px-3 py-2 text-sm outline-none transition focus:border-white/50'

/** Lets someone change their own password, which used to need an administrator. */
export function ChangePassword() {
  const api = useApi()
  const [open, setOpen] = useState(false)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)

  const close = () => {
    setOpen(false)
    setCurrent('')
    setNext('')
    setAgain('')
    setError('')
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (next.length < MIN_LENGTH) return setError(`Use at least ${MIN_LENGTH} characters.`)
    if (next !== again) return setError('The new passwords do not match.')
    setBusy(true)
    setError('')
    try {
      await api.changeOwnPassword(current, next)
      close()
      setDone(true)
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 403
          ? 'Your current password is not right.'
          : 'Your password was not changed. Please try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">Password</p>
          <p role="status" className="mt-0.5 text-xs text-white/45">
            {done
              ? 'Password changed. Your other devices need to sign in again.'
              : 'Changing it signs you out on your other devices.'}
          </p>
        </div>
        {!open && (
          <button
            onClick={() => {
              setDone(false)
              setOpen(true)
            }}
            className="rounded border border-white/20 px-4 py-2 text-sm transition hover:border-white/50"
          >
            Change password
          </button>
        )}
      </div>
      {open && (
        <form onSubmit={submit} className="mt-4 grid gap-3 sm:max-w-sm">
          <PasswordField label="Current password" autoComplete="current-password" value={current} onChange={setCurrent} />
          <PasswordField label="New password" autoComplete="new-password" value={next} onChange={setNext} />
          <PasswordField label="New password again" autoComplete="new-password" value={again} onChange={setAgain} />
          <p role="alert" className="text-sm text-red-300 empty:hidden">{error}</p>
          <div className="flex gap-2">
            <button
              disabled={busy}
              className="rounded bg-accent px-4 py-2 text-sm font-semibold transition hover:bg-accent-hot disabled:opacity-50"
            >
              {busy ? 'Saving…' : 'Save password'}
            </button>
            <button type="button" disabled={busy} onClick={close} className="px-4 py-2 text-sm text-white/60 hover:text-white">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  )
}

function PasswordField({ label, autoComplete, value, onChange }: {
  label: string
  autoComplete: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <label className="block text-xs text-white/60">
      <span className="mb-1 block">{label}</span>
      <input type="password" required autoComplete={autoComplete} value={value}
        onChange={(e) => onChange(e.target.value)} className={FIELD} />
    </label>
  )
}
