import { useId, useMemo, useState, type ReactNode } from 'react'
import { RecommendationSettings } from '../recommendations/client'
import { Link } from 'react-router-dom'
import { accountsToOffer, loadAccounts } from '../lib/accounts'
import { useAuth } from '../lib/auth'
import { useCurrentUser, useIsAdmin } from '../lib/queries'
import {
  BITRATE_OPTIONS,
  resetSettings,
  setSetting,
  useSettings,
  type Settings as SettingsShape,
} from '../lib/settings'
import { CLIENT_NAME, CLIENT_VERSION, deviceId } from '../lib/api'
import { ConnectionTest } from '../components/ConnectionTest'
import { JellyseerrSection } from '../components/JellyseerrSection'
import { ChangePassword } from '../components/ChangePassword'
import { ProfilePictureControl } from '../components/ProfilePictureControl'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { pageTitle } from '../lib/pageTitle'
import { MOTION_LABELS, MOTION_PREFERENCES, type MotionPreference } from '../lib/motion'
import { THEME_LABELS, THEME_PREFERENCES, type ThemePreference } from '../lib/theme'
import { useCultures } from '../lib/queries'
import { useSiteLinks } from '../lib/useSiteLinks'
import {
  SUBTITLE_FONT_LABELS,
  SUBTITLE_FONTS,
  SUBTITLE_POSITION_RANGE,
} from '../lib/subtitleStyle'

const SUBTITLE_COLORS = [
  { value: '#ffffff', label: 'White' },
  { value: '#f5e663', label: 'Yellow' },
  { value: '#8ce99a', label: 'Green' },
  { value: '#74c0fc', label: 'Blue' },
  { value: '#ffa8a8', label: 'Red' },
]


/**
 * The languages the server knows, as a list a person can pick from.
 *
 * Filed under the three-letter code because that is what Jellyfin reports on a
 * media stream, so a preference and a track are named the same way. Entries
 * without one are dropped: they could never match anything.
 */
function languageOptions(cultures: { DisplayName?: string | null; ThreeLetterISOLanguageName?: string | null }[] | undefined) {
  const seen = new Set<string>()
  return (cultures ?? [])
    .flatMap((c) => {
      const value = c.ThreeLetterISOLanguageName ?? ''
      const label = c.DisplayName ?? value
      if (!value || seen.has(value)) return []
      seen.add(value)
      return [{ value, label }]
    })
    .sort((a, b) => a.label.localeCompare(b.label))
}

export function Settings() {
  // The server's own language list, so a preference is named the way a media
  // stream is. Cached forever — it does not change while Liteflix is open.
  const cultures = useCultures()
  useDocumentTitle(pageTitle('Settings'))
  const { session, signOut, switchUser } = useAuth()
  const settings = useSettings()
  const { data: me } = useCurrentUser()
  const isAdmin = useIsAdmin()
  const [confirmReset, setConfirmReset] = useState(false)
  const resetId = useId()
  const { appServerUrl, classicUrl } = useSiteLinks()

  return (
    <div className="mx-auto max-w-3xl px-4 pb-24 pt-24 sm:px-8 sm:pt-28">
      <h1 className="mb-8 text-3xl font-bold sm:text-4xl">Settings</h1>

      <Section title="Account">
        {/* Only once the account is loaded: the control is built from the
            picture tag it carries, and a row with an empty right-hand side
            reads as a setting that is missing rather than one still arriving. */}
        {me && (
          <Row
            label="Profile picture"
            hint="Shown on the sign-in picker and beside your name. Removing it goes back to your initial."
          >
            <ProfilePictureControl user={me} />
          </Row>
        )}
        <Field label="Signed in as" value={session?.userName ?? '—'} />
        <Field label="Server" value={appServerUrl || (session?.server ?? '—')} />
        <Field label="This device" value={deviceId().slice(0, 8)} mono />
        {isAdmin && (
          <Row label="Server administration" hint="Manage users, tasks, and activity.">
            <Link
              to="/admin"
              className="rounded border border-white/20 px-4 py-2 text-sm transition hover:border-white/50"
            >
              Open dashboard
            </Link>
          </Row>
        )}
        <ChangePassword />
        <DeviceProfiles server={session?.server ?? ''} currentUserId={session?.userId} />
        <Row
          label="Switch user"
          hint="Hands the device over. Your profile stays here, so coming back is a tap and a password."
        >
          <button
            onClick={switchUser}
            className="rounded border border-white/20 px-4 py-2 text-sm transition hover:border-white/50"
          >
            Switch user
          </button>
        </Row>
        <Row
          label="Sign out"
          hint="Ends the session and takes your profile off this device's picker."
        >
          <button
            onClick={signOut}
            className="rounded bg-accent px-4 py-2 text-sm font-semibold transition hover:bg-accent-hot"
          >
            Sign out
          </button>
        </Row>
      </Section>

      {appServerUrl && (
        <Section title="Watch on your TV or phone">
          <ol className="list-decimal space-y-2 py-4 pl-9 pr-4 text-sm marker:text-white/45">
            <li>
              Install the free Jellyfin app from your app store. On iPhone, iPad or Apple TV, Infuse
              works too.
            </li>
            <li>
              When it asks for a server, enter{' '}
              <span className="select-all font-mono">{appServerUrl.replace(/^https:\/\//, '')}</span>.
            </li>
            <li>Sign in with the username and password you use here.</li>
          </ol>
        </Section>
      )}

      {classicUrl && (
        <Section title="Standard Jellyfin player">
          <Row
            label="Prefer the original?"
            hint="Same library and account. It also has options this site lacks, such as Quick Connect and library order."
          >
            <a
              href={classicUrl}
              className="rounded border border-white/20 px-4 py-2 text-sm transition hover:border-white/50"
            >
              Open Jellyfin
            </a>
          </Row>
        </Section>
      )}

      <Section title="Offline recommendations">
        <RecommendationSettings />
      </Section>

      <Section title="Playback">
        <Row
          label="Maximum quality"
          hint="Auto measures this connection before playing and asks for about 70% of what it finds, then steps down a rung if the video keeps buffering. A fixed cap makes the server transcode sooner and never changes."
        >
          <select
            value={settings.maxBitrate}
            onChange={(e) => setSetting('maxBitrate', Number(e.target.value))}
            className="rounded border border-white/20 bg-ink-soft px-3 py-2 text-sm outline-none transition hover:border-white/40"
          >
            {BITRATE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Row>

        {/* Directly under the setting it explains: the figure this reports is
            the one Auto hands the server, and the rung it names is one of the
            options in the menu above. */}
        <ConnectionTest />

        <Toggle
          name="autoplayNext"
          label="Autoplay next episode"
          hint="Roll straight into the following episode when one finishes."
          checked={settings.autoplayNext}
        />
        <Row
          label="Subtitle language"
          hint="Turned on automatically when a title has this language. A full track is preferred over a forced one, which carries only signs."
        >
          <select
            aria-label="Subtitle language"
            value={settings.subtitleLanguage}
            onChange={(e) => setSetting('subtitleLanguage', e.target.value)}
            className="max-w-48 shrink-0 rounded-lg border border-white/15 bg-ink-soft px-3 py-2 text-sm outline-none transition hover:border-white/35 focus-visible:border-white/60"
          >
            <option value="">No preference</option>
            {languageOptions(cultures.data).map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </Row>
        <Toggle
          name="subtitlesDefault"
          label="Subtitles on by default"
          hint="For titles with no track in the language above: turns on whichever track the file calls its default."
          checked={settings.subtitlesDefault}
        />
        <Toggle
          name="autoSkipIntros"
          label="Skip intros automatically"
          hint="Jumps past intros and recaps without asking. Credits are never skipped on their own, in case there is a scene after them."
          checked={settings.autoSkipIntros}
        />
        <Toggle
          name="rotateToLandscape"
          label="Rotate to landscape on phones"
          hint="Takes the player fullscreen and turns the picture sideways when playback starts, so a 16:9 film fills the handset. Touchscreens only, and iOS does not allow it at all."
          checked={settings.rotateToLandscape}
        />
      </Section>

      <Section title="Subtitle appearance">
        <Row
          label="Size"
          hint="Relative to the player's default. The preview below updates as you change it."
        >
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={50}
              max={300}
              step={5}
              value={settings.subtitleSize}
              onChange={(e) => setSetting('subtitleSize', Number(e.target.value))}
              className="w-40 accent-[var(--color-accent)]"
            />
            <span className="w-12 text-right text-sm tabular-nums text-white/60">
              {settings.subtitleSize}%
            </span>
          </div>
        </Row>

        <Row label="Colour">
          <div className="flex items-center gap-2">
            {SUBTITLE_COLORS.map((c) => (
              <button
                key={c.value}
                onClick={() => setSetting('subtitleColor', c.value)}
                aria-label={c.label}
                title={c.label}
                className={`size-7 rounded-full border-2 transition ${
                  settings.subtitleColor === c.value
                    ? 'border-white scale-110'
                    : 'border-white/25 hover:border-white/60'
                }`}
                style={{ backgroundColor: c.value }}
              />
            ))}
          </div>
        </Row>

        <Row label="Background" hint="A backing plate makes text readable over a bright scene.">
          <select
            value={settings.subtitleBackground}
            onChange={(e) =>
              setSetting('subtitleBackground', e.target.value as SettingsShape['subtitleBackground'])
            }
            className="rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-sm outline-none focus:border-white/40"
          >
            <option value="none">None (outlined text)</option>
            <option value="subtle">Subtle</option>
            <option value="solid">Solid</option>
          </select>
        </Row>

        <Row label="Font" hint="Applies to plain subtitles. ASS keeps the fonts its author chose.">
          <select
            value={settings.subtitleFont}
            onChange={(e) => setSetting('subtitleFont', e.target.value as SettingsShape['subtitleFont'])}
            className="rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-sm outline-none focus:border-white/40"
          >
            {(Object.keys(SUBTITLE_FONT_LABELS) as (keyof typeof SUBTITLE_FONT_LABELS)[]).map((f) => (
              <option key={f} value={f}>
                {SUBTITLE_FONT_LABELS[f]}
              </option>
            ))}
          </select>
        </Row>

        <Row
          label="Position"
          hint="How far above the bottom of the picture dialogue sits. Typeset signs stay where they were placed."
        >
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={SUBTITLE_POSITION_RANGE.min}
              max={SUBTITLE_POSITION_RANGE.max}
              step={1}
              value={settings.subtitlePosition}
              onChange={(e) => setSetting('subtitlePosition', Number(e.target.value))}
              className="w-40 accent-[var(--color-accent)]"
            />
            <span className="w-12 text-right text-sm tabular-nums text-white/60">
              {settings.subtitlePosition}%
            </span>
          </div>
        </Row>

        <Toggle
          name="subtitleOutline"
          label="Outline the text"
          hint="A hard edge around each letter. Helps most where the background is off."
          checked={settings.subtitleOutline}
        />

        <div className="px-4 py-5">
          <p className="mb-2 text-xs text-white/40">Preview</p>
          <div className="flex items-end justify-center rounded-lg bg-gradient-to-br from-sky-800 via-slate-700 to-amber-700 p-5">
            <span
              style={{
                fontSize: `${settings.subtitleSize / 100}rem`,
                color: settings.subtitleColor,
                backgroundColor:
                  settings.subtitleBackground === 'none'
                    ? 'transparent'
                    : settings.subtitleBackground === 'solid'
                      ? 'rgba(0,0,0,0.92)'
                      : 'rgba(0,0,0,0.55)',
                fontFamily: SUBTITLE_FONTS[settings.subtitleFont] || undefined,
                // Mirrors `subtitleCss`: an explicit outline wins, and the
                // softer shadow is only there when nothing is behind the text.
                textShadow: settings.subtitleOutline
                  ? '-1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0 0 4px rgba(0,0,0,0.9)'
                  : settings.subtitleBackground === 'none'
                    ? '0 1px 3px rgba(0,0,0,0.95), 0 0 6px rgba(0,0,0,0.8)'
                    : undefined,
              }}
              className="rounded px-2 py-0.5 text-center leading-snug"
            >
              This is what subtitles will look like.
            </span>
          </div>
        </div>
      </Section>

      <JellyseerrSection />

      <Section title="Appearance">
        <Row label="Theme" hint="The player and the home page's hero stay dark whatever this says — they sit on a picture.">
          <select
            aria-label="Theme"
            value={settings.theme}
            onChange={(e) => setSetting('theme', e.target.value as ThemePreference)}
            className="shrink-0 rounded-lg border border-white/15 bg-ink-soft px-3 py-2 text-sm outline-none transition hover:border-white/35 focus-visible:border-white/60"
          >
            {THEME_PREFERENCES.map((t) => (
              <option key={t} value={t}>
                {THEME_LABELS[t].label}
              </option>
            ))}
          </select>
        </Row>
        <p className="-mt-2 px-4 pb-2 text-xs text-white/40">{THEME_LABELS[settings.theme].hint}</p>

        <Row
          label="Motion"
          hint="Crossfades on the hero, card hover effects, count-ups and the recap sequence."
        >
          <select
            aria-label="Motion"
            value={settings.motion}
            onChange={(e) => setSetting('motion', e.target.value as MotionPreference)}
            className="shrink-0 rounded-lg border border-white/15 bg-ink-soft px-3 py-2 text-sm outline-none transition hover:border-white/35 focus-visible:border-white/60"
          >
            {MOTION_PREFERENCES.map((p) => (
              <option key={p} value={p}>
                {MOTION_LABELS[p].label}
              </option>
            ))}
          </select>
        </Row>
        <p className="-mt-2 text-xs text-white/40">{MOTION_LABELS[settings.motion].hint}</p>
      </Section>

      <Section title="About">
        {/* The same identity the server is told, so a bug report quoting this
            line matches the session the server has on record. */}
        <Field label="Client" value={`${CLIENT_NAME} ${CLIENT_VERSION}`} />
        {me?.Policy?.IsAdministrator != null && (
          <Field label="Role" value={me.Policy.IsAdministrator ? 'Administrator' : 'User'} />
        )}
        {/*
          Asks first, and says what it really does. "Restores every setting on
          this page" reads as device-local, and it is not: the settings that
          travel with the account are pushed to the server a second and a half
          later, so this lands on the TV and the phone as well. Nothing else
          in Liteflix changes another device's state from a single unguarded
          click.

          One ternary, the way the three other danger confirms in the app are
          written. As two siblings the row's hint and the confirm said the same
          thing twice over, and the body had none of the border or tint that
          marks the others as the point of no return.
        */}
        {!confirmReset ? (
          <Row
            label="Reset preferences"
            hint="Puts every setting on this page back to its default, here and on your other devices."
          >
            <button
              onClick={() => setConfirmReset(true)}
              className="rounded border border-white/20 px-4 py-2 text-sm transition hover:border-white/50"
            >
              Reset
            </button>
          </Row>
        ) : (
          <div className="px-4 py-4">
            {/*
              Announced and focused: pressing Reset unmounts the button that
              was pressed, so focus fell to the top of the document and a
              screen reader was told nothing. This is the last thing on the
              page, where on a phone it can appear below the fold — `autoFocus`
              scrolls it into view as well as giving the keyboard somewhere to
              be.
            */}
            <div
              role="alertdialog"
              aria-labelledby={`${resetId}-title`}
              aria-describedby={`${resetId}-body`}
              className="rounded-lg border border-accent/40 bg-accent/10 p-3"
            >
              <p id={`${resetId}-title`} className="text-sm text-white/85">
                Reset every preference?
              </p>
              <p id={`${resetId}-body`} className="mt-1 text-xs text-white/50">
                Subtitle style, autoplay, theme and the rest go back to their defaults. The ones
                that follow your account are sent to the server too, so this also resets them on
                every other device you are signed in on.
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  autoFocus
                  onClick={() => {
                    setConfirmReset(false)
                    resetSettings()
                  }}
                  className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold transition hover:bg-accent-hot"
                >
                  Yes, reset everything
                </button>
                <button
                  onClick={() => setConfirmReset(false)}
                  className="rounded-lg border border-white/20 px-4 py-2 text-sm transition hover:border-white/45"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}
      </Section>
    </div>
  )
}

/**
 * Who this device will offer on the login screen.
 *
 * Shown rather than left implicit because a shared device quietly accumulating
 * a list of names is the sort of thing people should be able to see — and
 * because the hint is the honest place to say what is and is not kept. No
 * request is made: `accountsToOffer` with no published users falls back to what
 * is remembered here, which is exactly the question being answered.
 */
function DeviceProfiles({ server, currentUserId }: { server: string; currentUserId?: string }) {
  const profiles = useMemo(
    () => accountsToOffer({ stored: loadAccounts(), publicUsers: [], server, currentUserId }),
    [server, currentUserId],
  )
  if (profiles.length === 0) return null

  return (
    <Row
      label="Profiles remembered here"
      hint="Names and pictures only — never a password, and never an access token. Switching asks for a password."
    >
      <div className="flex max-w-full flex-wrap justify-end gap-1.5">
        {profiles.map((p) => (
          <span
            key={p.userId}
            className={`truncate rounded-full border px-2.5 py-1 text-xs ${
              p.current ? 'border-accent/50 bg-accent/15 text-white' : 'border-white/15 text-white/60'
            }`}
          >
            {p.name}
            {p.current && ' · you'}
          </span>
        ))}
      </div>
    </Row>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-8">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-white/40">{title}</h2>
      <div className="divide-y divide-white/8 overflow-hidden rounded-xl border border-white/10 bg-ink-soft/60">
        {children}
      </div>
    </section>
  )
}

function Row({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        {hint && <p className="mt-0.5 text-xs text-white/45">{hint}</p>}
      </div>
      {children}
    </div>
  )
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <Row label={label}>
      <span className={`truncate text-sm text-white/60 ${mono ? 'font-mono' : ''}`}>{value}</span>
    </Row>
  )
}

function Toggle({
  name,
  label,
  hint,
  checked,
}: {
  name: keyof SettingsShape
  label: string
  hint: string
  checked: boolean
}) {
  return (
    <Row label={label} hint={hint}>
      <button
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => setSetting(name, !checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-white/20'
        }`}
      >
        {/*
          Positioned with `left`, not `translate-x`. An absolutely positioned
          element with no `left` resolves to its static position inside the
          button, and a translate then stacks on top of that — which pushed the
          knob a full knob-width off the track.
        */}
        <span
          className={`absolute top-0.5 size-5 rounded-full bg-white transition-[left] duration-200 ${
            checked ? 'left-[1.375rem]' : 'left-0.5'
          }`}
        />
      </button>
    </Row>
  )
}
