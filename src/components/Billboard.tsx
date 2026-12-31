import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client/models'
import { useApi } from '../lib/auth'
import { blurhashBackground } from '../lib/blurhash'
import { displayTitle, episodeCode, formatRuntime, isResumable, playedFraction } from '../lib/format'
import { MatchBadge } from './MatchBadge'
import { InfoIcon, PlayIcon } from './icons'
import { useReducedMotion } from '../lib/useReducedMotion'

/**
 * Full-bleed hero at the top of Home, cycling through its titles every 12s.
 *
 * Home draws those from what this person watches — part-way through, or
 * finished and worth another go — shuffled per visit, so the set changes rather
 * than showing the same titles forever.
 *
 * One picture is fetched at a time: the one on screen, then the one after it.
 * Fetching all of them at once made the only one anybody could see share a
 * phone's connection with four that nobody could.
 */
/*
  The hero's height, named once because two things need it and they must agree.

  While the queries behind the billboard are in flight there is nothing to show,
  and this used to render a 96px spacer. When the data landed the header grew to
  roughly 750px and threw everything below it 660px down the page — measured at
  0.44 of the home page's 0.50 layout-shift score, arriving 166ms in, which is
  late enough to be watched happening.

  Reserving the same box means the rows are laid out once, in the place they
  will stay.
*/
const HERO_HEIGHT = 'h-[68vh] min-h-[30rem] w-full sm:h-[84vh]'

// Its title and buttons sit on a backdrop, so they keep the dark palette
// whatever the rest of the page is doing.
const HERO_SURFACE = `on-media ${HERO_HEIGHT}`

export function Billboard({ items }: { items: BaseItemDto[] }) {
  const api = useApi()
  const navigate = useNavigate()
  const reduceMotion = useReducedMotion()
  const [index, setIndex] = useState(0)
  // Pictures that have arrived, or failed and are not going to.
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set())

  const pool = items
  const following = pool.length > 1 ? (index + 1) % pool.length : index
  // The hero spans the viewport, so ask for what is actually on screen rather
  // than a fixed 1920 that is too small on a wide display and wasteful on a phone.
  const heroWidth = typeof window === 'undefined' ? 1280 : window.innerWidth
  // A title with no picture has nothing to wait for, so it must not hold the rest up.
  const isSettled = (i: number) =>
    settled.has(pool[i]?.Id ?? '') || Boolean(pool[i] && !api.heroBackdropUrl(pool[i], heroWidth))
  const followingReady = following !== index && isSettled(index) && isSettled(following)

  // The wait starts once the next picture is here, so a slow connection holds
  // the current title rather than turning to a blur.
  useEffect(() => {
    if (!followingReady || reduceMotion) return
    const t = setTimeout(() => setIndex(following), 12_000)
    return () => clearTimeout(t)
  }, [followingReady, following, reduceMotion])

  // Same box as the real thing, holding the space open rather than filling it:
  // a skeleton here would be a large bright rectangle on what is usually a
  // sub-second wait.
  if (pool.length === 0) return <div className={HERO_SURFACE} aria-hidden />

  const item = pool[Math.min(index, pool.length - 1)]
  const backdrop = api.heroBackdropUrl(item, heroWidth)
  const logo = api.logoUrl(item, 640)

  // Say why this is here — an unexplained rewatch suggestion reads as a bug.
  const resuming = isResumable(item)
  const context = resuming
    ? item.Type === 'Episode'
      ? `Continue watching · ${episodeCode(item) ?? ''}`.trim()
      : 'Continue watching'
    : item.UserData?.Played
      ? 'Watch it again'
      : null

  return (
    <header className={`relative ${HERO_SURFACE}`}>
      {pool.map((candidate, i) => {
        const src = api.heroBackdropUrl(candidate, heroWidth)
        if (!src) return null
        const wanted = i === index || (i === following && isSettled(index))
        if (!wanted && !isSettled(i)) return null
        const settle = () => setSettled((ids) => new Set(ids).add(candidate.Id ?? ''))
        return (
          <img
            key={candidate.Id}
            src={src}
            alt=""
            fetchPriority={i === index ? 'high' : 'low'}
            decoding="async"
            onLoad={settle}
            onError={settle}
            aria-hidden={i !== index}
            className={`absolute inset-0 h-full w-full object-cover object-top ${
              reduceMotion ? '' : 'transition-opacity duration-[1200ms] ease-out'
            }`}
            style={{
              // Blurred preview underneath, so the hero is never a black void
              // while the backdrop crosses a phone connection.
              ...blurhashBackground(candidate, src),
              opacity: i === index ? 1 : 0,
            }}
          />
        )
      })}
      {!backdrop && <div className="absolute inset-0 bg-ink-soft" />}

      {/* Two-axis scrim: bottom fade into the rows, left fade behind the copy. */}
      {/*
        Two gradients doing two different jobs, which only became visible once
        there was a light theme.

        Upward: the hero dissolving into the page, so the rows that ride up
        into it have something to arrive on. That has to reach whatever the
        page is painted — `page`, not `ink`, because `ink` inside `on-media` is
        the dark palette's and would leave a dark band across a light page.

        Rightward: the scrim that makes the title and synopsis legible over a
        photograph. That is not a transition to anything and stays dark in both
        themes; `ink` here is the dark value, by way of `on-media`.
      */}
      <div className="absolute inset-0 bg-gradient-to-t from-page via-page/30 to-transparent" />
      {/* Stopping short of the bottom edge: the first row rides up into the
          hero by design, and a dark scrim running the full height put its
          title on a dark ground in the light theme — half a heading legible
          and half not. It only ever needed to cover the text above it. */}
      <div className="absolute inset-x-0 bottom-20 top-0 bg-gradient-to-r from-ink via-ink/50 to-transparent" />

      {/*
        Bottom padding here must exceed the negative margin Home applies to the
        row stack, otherwise the first row lands on top of these buttons.
      */}
      <div className="absolute inset-x-0 bottom-0 px-4 pb-16 sm:px-14 sm:pb-28">
        <div className="max-w-xl">
          {context && (
            <p className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-white/60">
              {context}
            </p>
          )}

          {logo ? (
            <img
              src={logo}
              alt={displayTitle(item)}
              decoding="async"
              className="mb-5 max-h-32 w-auto max-w-[85%] object-contain object-left drop-shadow-2xl sm:max-h-40"
            />
          ) : (
            <h1 className="mb-5 text-4xl font-black tracking-tight text-white drop-shadow-2xl sm:text-6xl">
              {displayTitle(item)}
            </h1>
          )}

          <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-white/75">
            <MatchBadge item={item} />
            {item.ProductionYear && <span>{item.ProductionYear}</span>}
            {item.OfficialRating && (
              <span className="border border-white/30 px-1.5 text-xs leading-relaxed">
                {item.OfficialRating}
              </span>
            )}
            {formatRuntime(item.RunTimeTicks) && <span>{formatRuntime(item.RunTimeTicks)}</span>}
          </div>

          {resuming && (
            <div className="mb-5 max-w-sm">
              <div className="h-1 overflow-hidden rounded-full bg-white/25">
                <div
                  className="h-full bg-accent"
                  style={{ width: `${Math.round(playedFraction(item) * 100)}%` }}
                />
              </div>
            </div>
          )}

          {item.Overview && (
            <p className="mb-6 line-clamp-3 text-sm text-white/80 drop-shadow sm:text-base">
              {item.Overview}
            </p>
          )}

          <div className="flex items-center gap-3">
            <button
              onClick={() => navigate(`/watch/${item.Id}`)}
              className="flex items-center gap-2 rounded bg-white px-6 py-2.5 text-sm font-bold text-black transition hover:bg-white/80 sm:text-base"
            >
              <PlayIcon className="size-5" />
              {resuming ? 'Resume' : 'Play'}
            </button>
            <button
              onClick={() => navigate(`/item/${item.Id}`)}
              className="flex items-center gap-2 rounded bg-white/20 px-6 py-2.5 text-sm font-bold text-white backdrop-blur transition hover:bg-white/30 sm:text-base"
            >
              <InfoIcon className="size-5" />
              More Info
            </button>
          </div>
        </div>
      </div>

      {/* Aligned to the button row, not the hero's edge — the bottom strip is
          overlapped by the first carousel. */}
      {pool.length > 1 && (
        <div className="absolute bottom-16 right-4 hidden gap-1.5 sm:bottom-28 sm:right-14 sm:flex">
          {pool.map((c, i) => (
            <button
              key={c.Id}
              onClick={() => setIndex(i)}
              aria-label={`Show ${displayTitle(c)}`}
              className={`h-1 rounded-full transition-all duration-300 ${
                i === index ? 'w-7 bg-white' : 'w-3 bg-white/35 hover:bg-white/60'
              }`}
            />
          ))}
        </div>
      )}
    </header>
  )
}
