import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import type Hls from 'hls.js'
import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client/models'
import { useApi } from '../lib/auth'
import { errorText } from '../lib/api'
import { useItem, useMediaSegments } from '../lib/queries'
import {
  NoPlayableStreamError,
  resolveFirstEpisode,
  resolvePlayableItem,
  resolveSiblingEpisodes,
  resolveStream,
  supportsMediaSource,
  type StreamPlan,
} from '../lib/playback'
import {
  boostGain,
  clampLevel,
  elementVolume,
  formatLevel,
  isBoosted,
  levelForPosition,
  positionForLevel,
  SLIDER_STEP,
  UNITY_POSITION,
} from '../lib/audioBoost'
import { useAudioBoost } from '../lib/useAudioBoost'
import { useProgressReporter } from '../lib/useProgressReporter'
import { useMediaSession } from '../lib/useMediaSession'
import { usePictureInPicture } from '../lib/usePictureInPicture'
import { useTapGestures, type TapFeedback } from '../lib/useTapGestures'
import { usePressGestures, type PressFeedback } from '../lib/usePressGestures'
import { HOLD_RATE } from '../lib/pressGesture'
import { useWakeLock } from '../lib/useWakeLock'
import { playerLoadingMessage } from '../lib/playerLoading'
import { useOrientationLock } from '../lib/useOrientationLock'
import { useSyncPlay } from '../lib/syncplay'
import { creditsStartSeconds, segmentAt, shouldAutoSkip, usableSegments } from '../lib/segments'
import type { MediaSegment } from '../lib/segments'
import { applySubtitleCss, subtitleCss } from '../lib/subtitleStyle'
import { formatOffset, subtitleOffsetStatus } from '../lib/subtitleOffset'
import { useSubtitleOffset } from '../lib/useSubtitleOffset'
import { assTrackFor, assWarmWanted, browserCanRenderAss } from '../lib/assSubtitles'
import { warmAssRenderer } from '../lib/assWarm'
import { useAssSubtitles } from '../lib/useAssSubtitles'
import { browserCanRenderPgs, pgsTrackFor, subtitleNeedsBurnIn } from '../lib/pgsSubtitles'
import { pickSubtitleTrack } from '../lib/subtitleLanguage'
import {
  choiceFor,
  recallSubtitleChoice,
  rememberSubtitleChoice,
  subtitleMemoryKey,
} from '../lib/subtitleMemory'
import { subtitleSizeStatus } from '../lib/subtitleStyle'
import { usePgsSubtitles } from '../lib/usePgsSubtitles'
import { PGS_PREPARING_AFTER_MS, pgsWaitMessage } from '../lib/pgsLoading'
import { SyncPlayMenu } from '../components/SyncPlayMenu'
import { Scrubber } from '../components/Scrubber'
import { ChapterList } from '../components/ChapterList'
import { chapterIndexAt, normalizeChapters } from '../lib/chapters'
import { selectTrickplay, trickplaySprite } from '../lib/trickplay'
import {
  clearQueue,
  nextInQueue,
  previousInQueue,
  queueFor,
  queuePosition,
  replaceInQueue,
} from '../lib/queue'
import {
  convertedVariants,
  convertsLargePicture,
  convertsPicture,
  findSmallerCopy,
  isAbove1080p,
  latestPosition,
  matchingTrack,
  mayLowerQuality,
} from '../lib/smallerCopy'
import { QueuePanel } from '../components/QueuePanel'
import { UpNext, upNextLeadSeconds } from '../components/UpNext'
import { SleepPrompt } from '../components/SleepPrompt'
import { SLEEP_DURATIONS_MINUTES } from '../lib/sleepTimer'
import { useSleepTimer } from '../lib/useSleepTimer'
import { useBandwidth } from '../lib/useBandwidth'
import { FALLBACK_BPS } from '../lib/bandwidth'
import { autoQualityLabel, formatMbps } from '../lib/bandwidth'
import {
  LONG_STALL_MS,
  assessStalls,
  dropMessage,
  nextStepDown,
  type Stall,
} from '../lib/adaptiveQuality'
import {
  BITRATE_OPTIONS,
  DEFAULT_SUBTITLE_SIZE,
  SUBTITLE_SIZE_STEP,
  clampSubtitleSize,
  setSetting,
  useSettings,
} from '../lib/settings'
import { displayTitle, episodeCode, formatTimecode, ticksToSeconds } from '../lib/format'
import {
  BackIcon,
  CastIcon,
  ChaptersIcon,
  ExitFullscreenIcon,
  FullscreenIcon,
  GearIcon,
  MuteIcon,
  NextTrackIcon,
  PauseIcon,
  PipIcon,
  PlayIcon,
  QueueIcon,
  RepeatIcon,
  Skip10Icon,
  SubtitlesIcon,
  VolumeIcon,
} from '../components/icons'
import { useDismissOnEscape } from '../lib/useDismissOnEscape'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { pageTitle } from '../lib/pageTitle'
import { backDestination } from '../lib/leavePlayer'

const IDLE_MS = 3000
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

/** The rungs a step-down can land on: the quality menu, without Auto. */
const QUALITY_LADDER = BITRATE_OPTIONS.map((o) => o.value).filter((v) => v > 0)

/** How long a step-down notice stays on screen. */
const NOTICE_MS = 6_000

type RepeatMode = 'off' | 'one' | 'all'
type AspectMode = 'fit' | 'fill' | 'stretch'

const ASPECTS: { value: AspectMode; label: string; hint: string }[] = [
  { value: 'fit', label: 'Fit', hint: 'Show the whole frame' },
  { value: 'fill', label: 'Fill', hint: 'Crop to fill the screen' },
  { value: 'stretch', label: 'Stretch', hint: 'Ignore the aspect ratio' },
]

export function Player() {
  const { itemId } = useParams<{ itemId: string }>()
  const [search] = useSearchParams()
  const api = useApi()
  const navigate = useNavigate()

  const settings = useSettings()
  // Clamped centrally: the Settings slider has its own bounds, and a second
  // control that did not share them could take the size somewhere the first
  // one cannot bring it back from.
  const setSubtitleSize = useCallback(
    (next: number) => setSetting('subtitleSize', clampSubtitleSize(next)),
    [],
  )
  const syncPlay = useSyncPlay()
  const { data: requestedItem } = useItem(itemId)

  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const idleTimer = useRef<number | undefined>(undefined)
  /** The control bars, so the idle timer can tell when focus is inside them. */
  const chromeRef = useRef<HTMLDivElement>(null)

  /*
    /watch/:id may point at a series or collection, so step down to a real
    episode before asking the server how to play it.

    This resolves an *id*, and deliberately not the item. The resolution is
    frozen — `staleTime: Infinity` — because re-resolving it mid-session, which
    a track change does on every switch, must not land on a different episode
    than the one playing. An item carries `UserData.PlaybackPositionTicks`
    along with it, though, and freezing the item froze the resume point with
    it: the position was reported and stored correctly, and then read back from
    a snapshot taken before the viewer had watched any of it. Leaving the
    player and going straight back in restarted the episode from zero, which is
    the bug this shape exists to prevent. The id is the only part of the answer
    that is safe to hold on to.
  */
  const playableId = useQuery({
    queryKey: ['playable', api.userId, itemId],
    queryFn: async () => {
      const resolved = await resolvePlayableItem(api, requestedItem!)
      // Thrown rather than returned as null: a null would disable the lookup
      // below, leaving the screen loading forever with nothing to report.
      if (!resolved.Id) {
        throw new Error(`There's nothing playable inside “${requestedItem?.Name ?? 'this item'}”.`)
      }
      return resolved.Id
    },
    enabled: Boolean(requestedItem),
    staleTime: Infinity,
    retry: false,
  })

  /*
    And the item itself, from the query a stop report invalidates — `item` is
    in `PLAYED_QUERY_KEYS` — so the resume point is always the one the server
    last recorded rather than one remembered from before playing.

    In the common case, /watch/ pointing straight at an episode, this is the
    same query as `requestedItem` above and costs no second request. Where it
    does fetch — stepping down from a series — it asks `/Items/{id}`, which
    answers with more than the Next Up row it replaces: chapters among it.
  */
  const playableItem = useItem(playableId.data)
  /*
    The resume point is read once, from the first item seen, and the cache
    answers with its old copy while it asks for a new one. So until that point
    has been read, an item still being refetched does not count as here yet.
  */
  const seededForRef = useRef<string | undefined>(undefined)
  const awaitingFreshItem =
    playableItem.isFetching && seededForRef.current !== playableItem.data?.Id
  const item = awaitingFreshItem ? undefined : playableItem.data

  /*
    Two queries, one question. Which of them is working or broken is an
    implementation detail of "what are we playing"; the screen only needs the
    answer, so they are folded together here rather than at each use.
  */
  const lookupLoading = playableId.isLoading || playableItem.isLoading || awaitingFreshItem
  const lookupFetching = playableId.isFetching || playableItem.isFetching
  // A failed background refresh is no reason to cover a film that is playing.
  const lookupError = playableId.error ?? (item ? null : playableItem.error) ?? null

  /*
    Track selection. Changing any of these re-resolves the stream, because the
    server decides audio and burned-in subtitles at transcode time.

    Seeded from the query string so a choice made on the detail page is applied
    to the first request — one transcode instead of starting, switching and
    restarting.
  */
  const numberParam = (key: string) => {
    const raw = search.get(key)
    if (raw == null) return undefined
    const value = Number(raw)
    return Number.isFinite(value) ? value : undefined
  }
  const requestedSource = search.get('source') ?? undefined
  const [audioIndex, setAudioIndex] = useState<number | undefined>(() => numberParam('audio'))
  const [burnedSubIndex, setBurnedSubIndex] = useState<number | undefined>(undefined)
  const [bitrateOverride, setBitrateOverride] = useState<number | undefined>()

  const [paused, setPaused] = useState(true)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [buffered, setBuffered] = useState(0)
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [controlsVisible, setControlsVisible] = useState(true)
  const [textTrackIndex, setTextTrackIndex] = useState<number | null>(null)
  /* Keyed on the item below, so a logo that fails for one does not hide the
     next one's. */
  const [logoFailed, setLogoFailed] = useState(false)
  const [menu, setMenu] = useState<'none' | 'settings' | 'subtitles' | 'queue' | 'chapters'>(
    'none',
  )
  const [speed, setSpeed] = useState(1)
  const [aspect, setAspect] = useState<AspectMode>('fit')
  const [repeat, setRepeat] = useState<RepeatMode>('off')
  const [showStats, setShowStats] = useState(false)
  const [castAvailable, setCastAvailable] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [waiting, setWaiting] = useState(false)

  /**
   * Where playback should pick up after the next stream (re)load. Seeded from
   * the server's resume point, then overwritten whenever a track change forces
   * a reload so the switch is seamless.
   */
  const resumeTargetRef = useRef(0)
  /** The position to hand to another copy of the title being played. */
  const carriedRef = useRef<{ itemId: string; seconds: number } | null>(null)
  if (item?.Id && seededForRef.current !== item.Id) {
    seededForRef.current = item.Id
    const saved = item.UserData?.PlaybackPositionTicks
      ? ticksToSeconds(item.UserData.PlaybackPositionTicks)
      : 0
    // The server keeps a position per copy, so where the viewer is in the film
    // comes from the copy they opened.
    resumeTargetRef.current =
      carriedRef.current?.itemId === item.Id ? carriedRef.current.seconds : saved
    carriedRef.current = null
  }

  /*
    Advancing an episode reuses this component — /watch/:id keeps the same
    instance — so the clock has to be reset by hand. Leaving the previous
    episode's position in state briefly makes the next one look finished, which
    fires the up-next card immediately and skips through the queue.
  */
  useEffect(() => {
    setCurrentTime(0)
    setDuration(0)
    setBuffered(0)
    setDismissedUpNext(null)
    setDismissedSkip(null)
    // A broken logo on one show must not hide the next one's.
    setLogoFailed(false)
  }, [item?.Id])

  /*
    The ceiling, in three layers.

    `chosen` is what a person picked — in the player menu, or in Settings.
    Zero is Auto, and Auto is where the other two come in: `bandwidth` is what
    the connection measured before the first frame, and `autoDrop` is where
    repeated buffering has since pushed it. Both are ignored the moment someone
    picks a figure themselves; a manual choice is a decision, not a hint.
    Both only apply where less than the original is any use: `mayLowerQuality`.
  */
  const chosen = bitrateOverride ?? settings.maxBitrate
  const auto = chosen === 0
  const [autoDrop, setAutoDrop] = useState<{ itemId: string; bps: number; startup?: boolean } | null>(null)
  const capped = auto && mayLowerQuality(item, requestedSource)
  const bandwidth = useBandwidth(capped, item?.Id ?? null)
  const measuredBitrate = capped && bandwidth.measured ? bandwidth.bps : null
  const noteBandwidth = bandwidth.note
  const currentDrop = autoDrop?.itemId === item?.Id ? autoDrop : null
  const droppedBitrate = currentDrop?.bps
  const startupFallback = auto && currentDrop?.startup === true
  // Without evidence of a slow link, let Jellyfin negotiate without a guessed cap.
  const uncappedStart = auto && droppedBitrate == null && measuredBitrate == null
  const effectiveBitrate = auto ? (droppedBitrate ?? measuredBitrate ?? 0) : chosen
  /** A step-down, said out loud. Keyed so two in a row both animate. */
  const [qualityNotice, setQualityNotice] = useState<{ text: string; key: number } | null>(null)

  /*
    Stall history, and whether this stream has ever played a frame.

    Refs rather than state: nothing here is rendered, and a re-render on every
    `waiting` event — which fire in bursts, exactly when the machine is already
    struggling — would be the worst possible time to ask React to do work.
  */
  const stallsRef = useRef<Stall[]>([])
  /** The copy a switch is heading for, so its first notice can say why. */
  const copyNoticeRef = useRef<string | null>(null)
  const stallStartRef = useRef<{ at: number; cause: Stall['cause'] } | null>(null)
  const longStallTimerRef = useRef<number | null>(null)
  const countedRef = useRef(false)
  const playedRef = useRef(false)
  /** Whether this title has played at all, on any stream and at any quality. */
  const watchedRef = useRef(false)

  /*
    The ladder resets with the episode, and the stall history with it. A
    step-down earned by the last episode is not forgotten — it went into the
    bandwidth cache, which this episode reads — but it is re-earned rather than
    assumed, and nothing from twenty minutes ago counts towards dropping this
    one.
  */
  useEffect(() => {
    // Between two titles there is no item for a moment, and nothing to reset.
    if (!item?.Id) return
    setQualityNotice(
      copyNoticeRef.current === item.Id
        ? { text: 'Playing a smaller copy. The 4K one would have to be converted.', key: Date.now() }
        : null,
    )
    copyNoticeRef.current = null
    stallsRef.current = []
    playedRef.current = false
    watchedRef.current = false
  }, [item?.Id])

  const streamQuery = useQuery({
    queryKey: [
      'stream',
      item?.Id,
      audioIndex,
      burnedSubIndex,
      effectiveBitrate,
      requestedSource,
    ],
    queryFn: () => {
      // The query is gated on this, but a throw here would be caught by the
      // query rather than crashing the render.
      if (!item?.Id) throw new Error('No playable item.')
      return resolveStream(api, item.Id, {
        startPositionSeconds: resumeTargetRef.current,
        audioStreamIndex: audioIndex,
        subtitleStreamIndex: burnedSubIndex,
        maxStreamingBitrate: effectiveBitrate || undefined,
        mediaSourceId: requestedSource,
      })
    },
    /*
      Auto waits for its measurement.

      Resolving first and re-resolving when the figure lands would start a
      transcode, throw it away and start another — and the first of those two
      is the unlimited one this whole feature exists to stop sending. The wait
      is one small download, and only when nothing was measured recently.
    */
    enabled: Boolean(item?.Id) && (!capped || bandwidth.bps != null),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })

  /*
    A 4K picture the server would have to convert live is not started: it takes
    the whole server and still buffers. If the library holds the same title at
    1080p, that plays instead. If it does not, the viewer is told, and decides.

    Not in a SyncPlay group, where everyone has to be on the same item.
  */
  const resolvedPlan: StreamPlan | null = streamQuery.data ?? null
  const inSyncGroup = Boolean(syncPlay?.group)
  const [convertAnyway, setConvertAnyway] = useState<string | null>(null)
  /** The stream found, on opening it, to offer this browser only a conversion. */
  const [convertedOnlyUrl, setConvertedOnlyUrl] = useState<string | null>(null)
  const mayConvert = inSyncGroup || convertAnyway === item?.Id
  const mayConvertRef = useRef(mayConvert)
  mayConvertRef.current = mayConvert
  const tooLarge =
    resolvedPlan != null &&
    !mayConvert &&
    (convertedOnlyUrl === resolvedPlan.url ||
      convertsLargePicture(resolvedPlan, burnedSubIndex != null))
  const smallerCopy = useQuery({
    queryKey: ['smallerCopy', api.userId, item?.Id],
    queryFn: () => findSmallerCopy(api, item!),
    enabled: tooLarge && Boolean(item?.Id),
    // Asked afresh each time: the answer carries the copy's resume point.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })
  const plan = tooLarge ? null : resolvedPlan
  const findingCopy = tooLarge && (smallerCopy.isLoading || Boolean(smallerCopy.data))
  const warnConversion = tooLarge && !findingCopy

  const copy = tooLarge ? smallerCopy.data : null
  useEffect(() => {
    if (!copy?.Id || !item?.Id || !resolvedPlan) return
    const from = resolvedPlan.mediaSource
    const to = copy.MediaSources?.[0]
    // None showing is only the viewer's choice if they turned them off. This
    // file may simply have had none to show, and the copy may.
    const showing = burnedSubIndex ?? textTrackIndex ?? undefined
    const remembered = recallSubtitleChoice(subtitleMemoryKey(item))
    const turnedOff =
      showing == null &&
      (subtitleShownRef.current === from.Id || remembered?.kind === 'off')
    if (turnedOff) autoPickedRef.current = to?.Id ?? undefined
    const subtitle = turnedOff
      ? undefined
      : matchingTrack('Subtitle', showing ?? numberParam('subtitle'), from, to)
    // Nothing to carry over by track, so the copy picks for itself. It is the
    // same film, so what was remembered for this file holds there too.
    if (!turnedOff && subtitle == null && !recallSubtitleChoice(subtitleMemoryKey(copy))) {
      rememberSubtitleChoice(subtitleMemoryKey(copy), remembered)
    }
    // Mid-film the place is where the viewer is. On opening, it is wherever
    // they last got to in either copy.
    const seconds = watchedRef.current
      ? resumeTargetRef.current
      : ticksToSeconds(latestPosition(item, copy))
    carriedRef.current = { itemId: copy.Id, seconds }
    copyNoticeRef.current = copy.Id
    replaceInQueue(item.Id, copy.Id)
    setAudioIndex(matchingTrack('Audio', audioIndex, from, to))
    setBurnedSubIndex(undefined)
    setTextTrackIndex(null)
    navigate(`/watch/${copy.Id}${subtitle == null ? '' : `?subtitle=${subtitle}`}`, {
      replace: true,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [copy?.Id])
  const retryNegotiation = uncappedStart && streamQuery.error instanceof NoPlayableStreamError

  useEffect(() => {
    if (retryNegotiation && item?.Id) {
      setAutoDrop({ itemId: item.Id, bps: FALLBACK_BPS, startup: true })
    }
  }, [item?.Id, retryNegotiation])


  const segments = useMediaSegments(item?.Id ?? undefined)

  const siblings = useQuery({
    queryKey: ['siblings', api.userId, item?.Id],
    queryFn: () => resolveSiblingEpisodes(api, item!),
    enabled: Boolean(item?.Id && item?.Type === 'Episode'),
    staleTime: 5 * 60 * 1000,
  })

  /*
    A shuffle queue, when one is running, decides what comes next — otherwise
    "next" would walk the series in order and quietly undo the shuffle.

    The queue lives in sessionStorage, so clearing or reordering it needs a
    render to be observed; `queueRevision` exists only to force that.
  */
  const [queueRevision, setQueueRevision] = useState(0)
  void queueRevision
  const queue = queueFor(item?.Id ?? undefined)
  const shuffle = queuePosition(item?.Id ?? undefined)
  const nextId = shuffle ? nextInQueue(item?.Id ?? undefined) : siblings.data?.next?.Id
  const previousId = shuffle
    ? previousInQueue(item?.Id ?? undefined)
    : siblings.data?.previous?.Id

  // The card needs the next episode's artwork and title, not just its id.
  const nextEpisode = useQuery({
    queryKey: ['item', api.userId, nextId],
    queryFn: () => api.item(nextId!),
    enabled: Boolean(nextId),
    staleTime: 5 * 60 * 1000,
  })

  const [dismissedUpNext, setDismissedUpNext] = useState<string | null>(null)
  const [dismissedSkip, setDismissedSkip] = useState<string | null>(null)
  const skipTargetRef = useRef<ReturnType<typeof segmentAt>>(null)
  /* Read by the key handler, which is bound once — a dependency on the list
     itself would tear the listener down and re-add it on every item load. */
  const hasChaptersRef = useRef(false)

  // Absolute media position — transcoded streams restart their clock at zero.
  const offset = plan?.startOffsetSeconds ?? 0
  const absoluteTime = currentTime + offset
  const absoluteDuration = item?.RunTimeTicks
    ? ticksToSeconds(item.RunTimeTicks)
    : duration + offset

  /*
    Read from the element, not from React state.

    `absoluteTime` is only as fresh as the last `timeupdate` that made it
    through a render, and a seek does not wait for either. Skipping forward and
    leaving straight away reported the position from before the skip — 0s while
    the video sat at 1291s — so the server was told, correctly and uselessly,
    where the viewer had been rather than where they were.

    The element always knows. State stays the fallback for the moment after
    unmount, when React has already taken the <video> away.
  */
  const livePosition = useCallback(
    () => (videoRef.current?.currentTime ?? currentTime) + offset,
    [currentTime, offset],
  )

  const { reportNow: reportPositionNow } = useProgressReporter({
    api,
    itemId: item?.Id ?? undefined,
    plan,
    positionSeconds: livePosition,
    paused,
    // Whichever way the track is reaching the screen, it is the same choice.
    subtitleStreamIndex: burnedSubIndex ?? textTrackIndex,
    /*
      Falling back to what the server picked, rather than sending nothing when
      the viewer has not chosen: a report with no audio index leaves Jellyfin's
      own `RememberAudioSelections` with nothing to remember, and leaves a
      dashboard watching this session unable to say which track is playing.
    */
    audioStreamIndex: audioIndex ?? plan?.mediaSource.DefaultAudioStreamIndex,
  })

  /*
    Leaving the player, without leaving the app.

    `navigate(-1)` is right when there is somewhere of ours to go back to. When
    there is not — the video was opened directly, or refreshed on — it loads a
    new document instead, and a document being torn down does not run React's
    cleanups, so the stop report that records the viewer's position never
    happens. Going home instead is a client-side navigation, which unmounts the
    player properly.
  */
  const leavePlayer = useCallback(() => {
    /*
      Report before navigating, not after.

      An unmount is a bad moment to read a position: React has already removed
      the <video>, so the reporter falls back to whatever last rendered — which
      after a skip is where the viewer was, not where they are. Here the
      element is still on the page and still knows.
    */
    reportPositionNow()
    // Split rather than passed through: react-router's `navigate` is
    // overloaded on the argument's type, and a `-1 | '/'` union fits neither.
    const destination = backDestination(window.history.state)
    if (destination === -1) navigate(-1)
    else navigate(destination, { replace: true })
  }, [navigate, reportPositionNow])

  /*
    Sleep timer. Firing pauses and nothing else — no navigation, no unmount —
    so someone who dozed off finds the episode exactly where it stopped, and
    the wake lock below releases on its own because it keys off `paused`.

    Pausing locally rather than through SyncPlay on purpose: one person falling
    asleep should not stop everyone else's watch party.
  */
  const sleep = useSleepTimer({
    itemId: item?.Id ?? null,
    positionSeconds: absoluteTime,
    durationSeconds: absoluteDuration,
    onFire: () => videoRef.current?.pause(),
  })
  const sleepBlocksAutoplay = sleep.status.blocksAutoplay
  const sleepFire = sleep.fire

  /** Re-resolve the stream from where we are now, not from the start. */
  const reloadFrom = useCallback(
    (apply: () => void) => {
      resumeTargetRef.current = absoluteTime
      apply()
    },
    [absoluteTime],
  )

  // ------------------------------------------------------------ attach media

  useEffect(() => {
    const video = videoRef.current
    if (!video || !plan || !item?.Id) return
    const activeItemId = item.Id

    setError(null)
    let cancelled = false
    let started = false
    let fellBack = false
    let startupTimer: number | undefined
    const retryStartup = () => {
      if (!uncappedStart || started || fellBack) return false
      fellBack = true
      window.clearTimeout(startupTimer)
      setAutoDrop({ itemId: activeItemId, bps: FALLBACK_BPS, startup: true })
      return true
    }
    const onPlaying = () => {
      started = true
      window.clearTimeout(startupTimer)
    }
    const onError = () => {
      if (!retryStartup() && !fellBack) setError('This file could not be played.')
    }
    const play = () => {
      void video.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          window.clearTimeout(startupTimer)
        }
      })
    }
    video.addEventListener('playing', onPlaying)
    video.addEventListener('error', onError)
    const giveUp = () => setError('Playback did not start. Check your connection and retry.')
    // A file that is only slow to open would open no faster converted.
    if (uncappedStart && !capped) startupTimer = window.setTimeout(giveUp, 30_000)
    else if (uncappedStart) startupTimer = window.setTimeout(retryStartup, 8_000)
    else if (startupFallback) startupTimer = window.setTimeout(giveUp, 15_000)

    const seekToTarget = () => {
      if (cancelled) return
      // Non-HLS transcodes are already cut at the requested position.
      if (plan.startOffsetSeconds > 0) return
      const target = resumeTargetRef.current
      if (target > 5 && target < (video.duration || Infinity) - 10) {
        video.currentTime = target
      }
    }

    const playNatively = () => {
      // Safari plays HLS natively; direct/direct-stream is a plain file URL.
      video.src = plan.url
      video.addEventListener('loadedmetadata', seekToTarget, { once: true })
      play()
    }

    /*
      hls.js is half a megabyte, so it is fetched only when it will actually
      be used — not on direct play, and never on a browser without Media
      Source Extensions, where `Hls.isSupported()` would just return false
      after the download. iPhones fall in that second group, so they were
      paying the whole cost to then play through the native path anyway.
    */
    if (plan.isHls && supportsMediaSource()) {
      void import('hls.js').then(({ default: Hls }) => {
        if (cancelled) return
        if (!Hls.isSupported()) return playNatively()

        const hls = new Hls({
          autoStartLoad: false,
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 90,
        })
        hlsRef.current = hls
        hls.loadSource(plan.url)
        hls.attachMedia(video)
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          // What is left here is what this browser can decode. Given a variant
          // the server only copies, the one it converts is never worth asking
          // for, not even as a fallback when a segment is slow to arrive.
          const converted = convertedVariants(hls.levels.map((level) => level.uri))
          if (converted.length < hls.levels.length) {
            for (const index of converted.reverse()) hls.removeLevel(index)
          } else if (!mayConvertRef.current && isAbove1080p(plan.mediaSource)) {
            window.clearTimeout(startupTimer)
            setConvertedOnlyUrl(plan.url)
            return
          }
          hls.startLoad()
          seekToTarget()
          play()
        })
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal || retryStartup() || fellBack) return
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad()
          else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError()
          else setError('Playback failed. The server may not be able to transcode this file.')
        })
      }).catch(() => {
        if (!cancelled && !retryStartup() && !fellBack) setError('The player failed to load. Check your connection and retry.')
      })
    } else {
      playNatively()
    }

    return () => {
      cancelled = true
      window.clearTimeout(startupTimer)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('error', onError)
      video.removeEventListener('loadedmetadata', seekToTarget)
      hlsRef.current?.destroy()
      hlsRef.current = null
      video.removeAttribute('src')
      video.load()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capped, item?.Id, plan, startupFallback, uncappedStart])

  /*
    The speed the viewer chose, as opposed to the rate the element happens to
    be running at — SyncPlay nudges the latter by a percent or two to close a
    drift. Kept in a ref so drift correction can read it without the group
    re-registering the player every time the speed menu is touched.
  */
  const speedRef = useRef(speed)
  speedRef.current = speed

  // Declared here because `registerPlayer` runs above the gesture hook that
  // fills it in, and the two need to see each other.
  const isHoldingRef = useRef<(() => boolean) | null>(null)

  /*
    Playback rate is reset by every source change, so reapply it. This also
    deliberately overwrites any drift correction in flight: reaching for the
    speed menu is an intent, and the group defers to it rather than fighting.
  */
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = speed
  }, [speed, plan])

  // ------------------------------------------------------------ video events

  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    const onTime = () => {
      setCurrentTime(video.currentTime)
      const b = video.buffered
      setBuffered(b.length ? b.end(b.length - 1) : 0)
    }
    // `timeupdate` does not fire while a seek is in flight, so without this the
    // clock and everything derived from it stay where they were until playback
    // resumes.
    const onSeeked = () => setCurrentTime(video.currentTime)
    const onDuration = () => setDuration(video.duration || 0)
    const onPlay = () => setPaused(false)
    const onPause = () => setPaused(true)
    const onVolume = () => {
      setVolume(video.volume)
      setMuted(video.muted)
    }
    const onWaiting = () => setWaiting(true)
    const onPlaying = () => {
      setWaiting(false)
      watchedRef.current = true
    }

    video.addEventListener('timeupdate', onTime)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('progress', onTime)
    video.addEventListener('durationchange', onDuration)
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)
    video.addEventListener('volumechange', onVolume)
    video.addEventListener('waiting', onWaiting)
    video.addEventListener('playing', onPlaying)

    return () => {
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('progress', onTime)
      video.removeEventListener('durationchange', onDuration)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('volumechange', onVolume)
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('playing', onPlaying)
    }
  }, [])

  /*
    Adaptive quality: watch the stalls, and stop asking for a stream this
    connection has already failed to carry. The rule itself is in
    `adaptiveQuality.ts`; this is the part that has to touch the element.

    Attached separately from the other media listeners because those are bound
    once, with no dependencies, and this one has to see the current ceiling.
    Its dependencies are all things that change on a real event — a new stream,
    a new ceiling — and never on a `timeupdate`, because re-running it four
    times a second would clear the five-second timer before it could ever fire.
  */
  useEffect(() => {
    const video = videoRef.current
    if (!video || !plan || !auto || !item?.Id) return
    // Lowering an original at 1080p or below would only start a conversion.
    if (!capped && !convertsPicture(plan, burnedSubIndex != null)) return
    const activeItemId = item.Id

    /*
      Every run of this effect is a new stream or a new ceiling, so the next
      stall is this stream opening rather than this stream failing — which is
      the difference between a step-down and a step-down on every track change.
    */
    playedRef.current = false
    stallStartRef.current = null

    const clearLongTimer = () => {
      if (longStallTimerRef.current != null) {
        clearTimeout(longStallTimerRef.current)
        longStallTimerRef.current = null
      }
    }

    const record = (stall: Stall) => {
      stallsRef.current = [...stallsRef.current, stall]
      if (!assessStalls(stallsRef.current, Date.now()).drop) return

      const current = effectiveBitrate || plan.mediaSource.Bitrate || 0
      const lower = nextStepDown(QUALITY_LADDER, current)
      const next = uncappedStart && lower != null ? Math.min(lower, FALLBACK_BPS) : lower
      // Already on the bottom rung. Nothing left to try, and a fourth notice
      // saying so in three minutes would be the app complaining at someone
      // about their own internet.
      if (next == null) return

      stallsRef.current = []
      // Resolved from the element, not from `absoluteTime`: a stall means no
      // `timeupdate` has landed for a while, and resuming from the last one
      // would rewind the picture by however long it was frozen.
      resumeTargetRef.current = video.currentTime + plan.startOffsetSeconds
      noteBandwidth(next)
      setQualityNotice({ text: dropMessage(next), key: Date.now() })
      setAutoDrop({ itemId: activeItemId, bps: next })
    }

    const onWaiting = () => {
      const cause: Stall['cause'] = video.seeking
        ? 'seek'
        : playedRef.current
          ? 'playback'
          : 'startup'
      stallStartRef.current = { at: Date.now(), cause }
      countedRef.current = false
      clearLongTimer()
      /*
        A stall that is still going is the one worth acting on, so it is timed
        rather than waited out: counting it only once the picture comes back
        means a thirty-second freeze is reported as one stall, thirty seconds
        too late.
      */
      longStallTimerRef.current = window.setTimeout(() => {
        const start = stallStartRef.current
        if (!start) return
        countedRef.current = true
        record({ at: start.at, durationMs: LONG_STALL_MS, cause: start.cause })
      }, LONG_STALL_MS)
    }

    const onPlaying = () => {
      playedRef.current = true
      clearLongTimer()
      const start = stallStartRef.current
      stallStartRef.current = null
      if (!start || countedRef.current) return
      record({ at: start.at, durationMs: Date.now() - start.at, cause: start.cause })
    }

    video.addEventListener('waiting', onWaiting)
    video.addEventListener('playing', onPlaying)
    return () => {
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('playing', onPlaying)
      clearLongTimer()
    }
  }, [auto, burnedSubIndex, capped, effectiveBitrate, item?.Id, noteBandwidth, plan, uncappedStart])

  // The notice is an aside, not a dialog: it says what happened and goes away.
  useEffect(() => {
    if (!qualityNotice) return
    const timer = setTimeout(() => setQualityNotice(null), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [qualityNotice])

  useEffect(() => {
    const onFsChange = () => setFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  // Cast / AirPlay availability, via the Remote Playback API. Not every browser
  // implements it, and it rejects outright when the page isn't allowed to cast.
  useEffect(() => {
    const video = videoRef.current
    if (!video || !('remote' in video)) return
    let watchId: number | undefined
    video.remote
      .watchAvailability((available) => setCastAvailable(available))
      .then((id) => {
        watchId = id
      })
      .catch(() => setCastAvailable(false))
    return () => {
      video.remote?.cancelWatchAvailability(watchId).catch(() => {})
    }
  }, [])

  // ----------------------------------------------------------- end behaviour

  const goTo = useCallback(
    (target: BaseItemDto | null | undefined) => {
      if (target?.Id) navigate(`/watch/${target.Id}`, { replace: true })
    },
    [navigate],
  )

  const goToId = useCallback(
    (id?: string | null) => {
      if (id) navigate(`/watch/${id}`, { replace: true })
    },
    [navigate],
  )

  useEffect(() => {
    const video = videoRef.current
    if (!video || !item) return

    const onEnded = async () => {
      /*
        A sleep timer due before this item ends owns the ending: nothing starts
        itself, not the next episode and not a repeat. Firing here as well as
        on the countdown covers the item whose reported runtime is a second or
        two longer than the media, where the remainder never quite reaches zero.
      */
      if (sleepBlocksAutoplay) return sleepFire()
      if (repeat === 'one') {
        video.currentTime = 0
        void video.play().catch(() => {})
        return
      }
      if (nextId && (repeat === 'all' || settings.autoplayNext)) return goToId(nextId)
      // End of the series with repeat-all on: wrap to the first episode.
      if (repeat === 'all' && !nextId) {
        goTo(await resolveFirstEpisode(api, item).catch(() => null))
      }
    }

    video.addEventListener('ended', onEnded)
    return () => video.removeEventListener('ended', onEnded)
  }, [api, item, repeat, settings.autoplayNext, nextId, goTo, goToId, sleepBlocksAutoplay, sleepFire])

  // --------------------------------------------------------------- controls

  const playLocally = useCallback(() => {
    void videoRef.current?.play().catch(() => {})
  }, [])

  const pauseLocally = useCallback(() => {
    videoRef.current?.pause()
  }, [])

  const seekAbsoluteLocally = useCallback(
    (absolute: number) => {
      const v = videoRef.current
      if (!v || !plan) return
      v.currentTime = Math.max(0, absolute - plan.startOffsetSeconds)
    },
    [plan],
  )

  /*
    In a SyncPlay group the server owns the timeline: these ask it to act and
    the command comes back over the socket for everyone at once. Outside a
    group the same calls fall through to the local player.
  */
  const inGroup = Boolean(syncPlay?.group)

  const requestPlay = useCallback(
    () => (syncPlay ? syncPlay.requestPlay() : playLocally()),
    [syncPlay, playLocally],
  )

  const requestPause = useCallback(
    () => (syncPlay ? syncPlay.requestPause() : pauseLocally()),
    [syncPlay, pauseLocally],
  )

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) requestPlay()
    else requestPause()
  }, [requestPlay, requestPause])

  const seekAbsolute = useCallback(
    (absolute: number) => {
      if (syncPlay && inGroup) return syncPlay.requestSeek(absolute)
      seekAbsoluteLocally(absolute)
    },
    [syncPlay, inGroup, seekAbsoluteLocally],
  )

  const seekBy = useCallback(
    (delta: number) => {
      const v = videoRef.current
      if (!v || !plan) return
      const target = Math.max(
        0,
        Math.min(v.currentTime + delta, v.duration || Infinity) + plan.startOffsetSeconds,
      )
      seekAbsolute(target)
    },
    [plan, seekAbsolute],
  )

  const doSkip = useCallback(() => {
    if (!skipTargetRef.current) return
    seekAbsolute(skipTargetRef.current.skipToSeconds)
  }, [seekAbsolute])

  // ------------------------------------------------------ system integration

  const pip = usePictureInPicture(videoRef)
  const togglePip = pip.toggle

  /*
    Volume and boost are one control, because to a viewer they are one thing:
    "louder". Below 100% that is the element's own volume; above it the element
    stays wide open and a gain node carries the rest, so the two are never
    fighting over the same decibels. `level` is the product of both, which is
    what the slider and the readout are actually describing.
  */
  const boost = useAudioBoost(videoRef)
  const setBoostGain = boost.setGain
  const level = muted ? 0 : volume * boost.gain
  const levelPosition = positionForLevel(level)
  // Read by the swipe gesture, which is declared further down.
  const levelPositionRef = useRef(levelPosition)
  levelPositionRef.current = levelPosition
  const setLevel = useCallback(
    (next: number) => {
      const v = videoRef.current
      if (!v) return
      const target = clampLevel(next)
      v.volume = elementVolume(target)
      v.muted = target === 0
      setBoostGain(boostGain(target))
    },
    [setBoostGain],
  )

  // Enter-only, and the exact call the fullscreen button makes — automatic
  // and manual routes into fullscreen should not differ.
  const enterFullscreen = useCallback(
    () => document.documentElement.requestFullscreen().catch(() => {}),
    [],
  )

  /*
    Turn the handset sideways so a 16:9 picture fills it. Fullscreen is a
    precondition of the rotation, so the hook takes care of both — and undoes
    both, because an orientation lock outlives the page that set it.
  */
  useOrientationLock({
    enabled: settings.rotateToLandscape,
    fullscreen,
    playing: !paused,
    enterFullscreen,
  })

  // The screen is allowed to sleep the moment playback stops, so a paused
  // episode left on the sofa does not burn the battery down.
  useWakeLock(!paused)

  const goNext = useCallback(() => goToId(nextId), [goToId, nextId])
  const goPrevious = useCallback(() => goToId(previousId), [goToId, previousId])
  const squareArtwork = useCallback(
    (edge: number) => (item ? api.coverUrl(item, edge, edge) : null),
    [api, item],
  )

  useMediaSession({
    item,
    artwork: squareArtwork,
    paused,
    // Absolute, so the lock-screen scrubber matches the episode rather than
    // the transcode's own clock.
    positionSeconds: absoluteTime,
    durationSeconds: absoluteDuration,
    playbackRate: speed,
    onPlay: requestPlay,
    onPause: requestPause,
    onSeekTo: seekAbsolute,
    onSeekBy: seekBy,
    onNext: nextId ? goNext : undefined,
    onPrevious: previousId ? goPrevious : undefined,
  })

  // ::cue cannot be styled inline, so it goes through a managed stylesheet
  // that lives only while the player is mounted.
  useEffect(() => {
    applySubtitleCss(subtitleCss(settings))
    return () => applySubtitleCss(null)
  }, [settings])

  // Hand the group a way to drive this player.
  useEffect(() => {
    if (!syncPlay) return
    syncPlay.registerPlayer({
      play: playLocally,
      pause: pauseLocally,
      seekTo: seekAbsoluteLocally,
      position: () => (videoRef.current?.currentTime ?? 0) + (plan?.startOffsetSeconds ?? 0),
      isPlaying: () => !(videoRef.current?.paused ?? true),
      playbackRate: () => videoRef.current?.playbackRate ?? 1,
      /*
        A press-and-hold counts as a deliberate speed for as long as it lasts.
        Reporting it here is what makes drift correction stand off, reusing the
        same rule that keeps it from fighting the speed menu — otherwise the
        correction pulls the rate back out of the hold within 250ms and the
        gesture does nothing at all while in a group.
      */
      chosenRate: () => (isHoldingRef.current?.() ? HOLD_RATE : speedRef.current),
      setPlaybackRate: (rate: number) => {
        if (videoRef.current) videoRef.current.playbackRate = rate
      },
      playlistItemId: item?.Id ?? undefined,
    })
    return () => syncPlay.registerPlayer(null)
  }, [syncPlay, playLocally, pauseLocally, seekAbsoluteLocally, plan, item?.Id])

  // Stalling here has to hold the whole group, not just this screen.
  useEffect(() => {
    syncPlay?.reportBuffering(waiting)
  }, [syncPlay, waiting])

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void document.documentElement.requestFullscreen().catch(() => {})
  }, [])

  const nudgeActivity = useCallback(() => {
    setControlsVisible(true)
    window.clearTimeout(idleTimer.current)
    /*
      Never hidden out from under the keyboard.

      Hiding sets the whole chrome to `visibility: hidden`, and that blurs
      whatever is inside it — so three seconds after the last keypress the
      scrubber the viewer was seeking with was blurred to `<body>` and Home,
      End, PageUp and PageDown stopped working. CSS cannot hold it open: by the
      time a `:focus-within` rule would apply, the element it would apply to has
      already lost the focus.

      `:focus-visible` rather than focus of any kind, because a button clicked
      with a mouse keeps the focus afterwards — on plain `contains`, one click
      on the volume would have pinned the whole chrome over the film for good.
      Asked at the moment of hiding and asked again three seconds later, so the
      chrome still leaves on its own once the keyboard has moved off it.
    */
    function settle(): void {
      const active = document.activeElement
      const heldByKeyboard =
        active instanceof HTMLElement &&
        Boolean(chromeRef.current?.contains(active)) &&
        active.matches(':focus-visible')
      if (heldByKeyboard) {
        idleTimer.current = window.setTimeout(settle, IDLE_MS)
        return
      }
      setControlsVisible(false)
    }
    idleTimer.current = window.setTimeout(settle, IDLE_MS)
  }, [])

  useEffect(() => {
    nudgeActivity()
    return () => window.clearTimeout(idleTimer.current)
  }, [nudgeActivity])

  const showControls = controlsVisible || paused || menu !== 'none' || waiting

  /*
    A touch only keeps the controls alive, never summons them. Revealing them
    is the tap gesture's job, and a nudge here would fire first — on the
    `touchstart` half of the very tap being asked to hide them.
  */
  const nudgeOnTouch = useCallback(() => {
    if (controlsVisible) nudgeActivity()
  }, [controlsVisible, nudgeActivity])

  const toggleControls = useCallback(() => {
    if (showControls) {
      window.clearTimeout(idleTimer.current)
      setControlsVisible(false)
    } else {
      nudgeActivity()
    }
  }, [showControls, nudgeActivity])

  /*
    Touch gestures on the video itself: one tap for the controls, two near an
    edge to jump. `seekFlash` exists because a double tap usually happens with
    the chrome hidden, and a jump nothing acknowledges reads as a dropped tap.
  */
  const [seekFlash, setSeekFlash] = useState<TapFeedback | null>(null)
  const flashTimer = useRef<number | undefined>(undefined)
  const showSeekFlash = useCallback((feedback: TapFeedback | null) => {
    setSeekFlash(feedback)
    window.clearTimeout(flashTimer.current)
    if (feedback) flashTimer.current = window.setTimeout(() => setSeekFlash(null), 650)
  }, [])
  useEffect(() => () => window.clearTimeout(flashTimer.current), [])

  const onVideoPointerUp = useTapGestures({
    onSeekBy: seekBy,
    onTogglePlay: togglePlay,
    onSingleTap: toggleControls,
    onFeedback: showSeekFlash,
  })

  /*
    Drag and hold, on the same finger as the taps above: a vertical drag on the
    right half sets the volume, a press and hold runs at 2× until it is
    released. Both swallow their own release, so the tap handler above only
    ever sees a press that stayed still and brief.
  */
  const [pressFlash, setPressFlash] = useState<PressFeedback | null>(null)
  const pressGestures = usePressGestures({
    videoRef,
    onTap: (e) => (menu === 'none' ? onVideoPointerUp(e) : setMenu('none')),
    onFeedback: setPressFlash,
    chosenRate: () => speedRef.current,
    volumePosition: () => levelPositionRef.current,
    setVolumePosition: (position) => {
      const next = levelForPosition(position)
      setLevel(next)
      return next
    },
  })
  isHoldingRef.current = pressGestures.isHolding

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return
      nudgeActivity()
      switch (e.key) {
        case ' ':
        case 'k':
          e.preventDefault()
          togglePlay()
          break
        case 'ArrowRight':
          seekBy(e.shiftKey ? 60 : 10)
          break
        case 'ArrowLeft':
          seekBy(e.shiftKey ? -60 : -10)
          break
        case 'ArrowUp':
          setLevel(level + 0.1)
          break
        case 'ArrowDown':
          setLevel(level - 0.1)
          break
        case 'f':
          toggleFullscreen()
          break
        case 'm':
          if (videoRef.current) videoRef.current.muted = !videoRef.current.muted
          break
        case 'c':
          setTextTrackIndex((i) => (i === null ? (plan?.subtitles.find((s) => s.url)?.index ?? null) : null))
          break
        // Shift, because a bare `c` already toggles subtitles. Silent where
        // the item has no chapters, rather than opening an empty menu.
        case 'C':
          if (hasChaptersRef.current) setMenu((m) => (m === 'chapters' ? 'none' : 'chapters'))
          break
        case 'n':
          goToId(nextId)
          break
        case 'p':
          goToId(previousId)
          break
        // j/l alongside the arrows: the convention every video site shares.
        case 'j':
          seekBy(-10)
          break
        case 'l':
          seekBy(10)
          break
        case 's':
          if (skipTargetRef.current) doSkip()
          break
        case '<':
        case ',':
          setSpeed((v) => SPEEDS[Math.max(0, SPEEDS.indexOf(v) - 1)] ?? v)
          break
        case '>':
        case '.':
          setSpeed((v) => SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(v) + 1)] ?? v)
          break
        case '0':
        case '1':
        case '2':
        case '3':
        case '4':
        case '5':
        case '6':
        case '7':
        case '8':
        case '9':
          if (absoluteDuration > 0) seekAbsolute((Number(e.key) / 10) * absoluteDuration)
          break
        // Shift, because a bare `p` is already "previous episode".
        case 'P':
          togglePip()
          break
        case 'i':
          setShowStats((v) => !v)
          break
        case 'Escape':
          if (menu !== 'none') setMenu('none')
          // `leavePlayer`, not `navigate(-1)`: the back arrow and the failure
          // panel both use it, and three ways out of one screen must not
          // disagree about where back is — least of all the one that skips the
          // position report.
          else if (!document.fullscreenElement) leavePlayer()
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // `togglePip` and not `pip`: the hook returns a fresh object every render,
    // which would tear down and re-add this listener on every timeupdate.
  }, [togglePlay, seekBy, toggleFullscreen, nudgeActivity, leavePlayer, plan, nextId, previousId, goToId, menu, togglePip, setLevel, level])

  /*
    Apply a subtitle chosen on the detail page. Which mechanism depends on the
    track: text subtitles attach client-side, image ones (PGS/VOBSUB) have to be
    burned in by the server, which costs a reload.
  */
  const requestedSub = numberParam('subtitle')
  const seededSubRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!plan || requestedSub == null) return
    if (seededSubRef.current === plan.mediaSource.Id) return
    seededSubRef.current = plan.mediaSource.Id ?? undefined
    const track = plan.subtitles.find((s) => s.index === requestedSub)
    if (!track) return
    if (subtitleNeedsBurnIn(track, plan.mediaSource.Size)) setBurnedSubIndex(track.index)
    else setTextTrackIndex(track.index)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan])

  /*
    Turn on the subtitles this viewer asked for, unless the detail page already
    chose a track. Which one — and whether any — is `pickSubtitleTrack`, which
    knows about languages, forced tracks and the formats Liteflix can actually
    draw.
  */
  /*
    Once per file, and the guard is not a nicety.

    This picks a track for somebody who has not picked one, and it runs on
    every new plan. That was harmless while the only thing it could do was set
    `textTrackIndex`, which the plan does not depend on. It can now ask for a
    burn-in, and the plan *does* depend on that — so choosing a track in the
    menu produced a new plan, which re-ran this, which put the preferred track
    back, which produced another plan. The subtitle appeared not to change at
    all, because it changed twice.

    Keyed on the media source rather than the item so a different version of
    the same film still gets a choice made for it.
  */
  const autoPickedRef = useRef<string | undefined>(undefined)
  /** The file that last had subtitles on screen, so none now means turned off. */
  const subtitleShownRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (plan && (burnedSubIndex ?? textTrackIndex) != null) {
      subtitleShownRef.current = plan.mediaSource.Id ?? undefined
    }
  }, [plan, burnedSubIndex, textTrackIndex])
  useEffect(() => {
    if (!plan || requestedSub != null) return
    if (autoPickedRef.current === plan.mediaSource.Id) return
    autoPickedRef.current = plan.mediaSource.Id ?? undefined
    const chosen = pickSubtitleTrack({
      subtitles: plan.subtitles,
      preferredLanguage: settings.subtitleLanguage,
      onByDefault: settings.subtitlesDefault,
      remembered: recallSubtitleChoice(subtitleMemoryKey(item)),
    })
    if (chosen == null) return
    /*
      Through the same question the menu and the deep link ask. A track chosen
      for somebody rather than by them still has to be a track that appears:
      picked silently and then left waiting minutes on an extraction is the
      version of this nobody would have reported, because it looks like the
      file simply having no subtitles.
    */
    const track = plan.subtitles.find((t) => t.index === chosen)
    if (subtitleNeedsBurnIn(track, plan.mediaSource.Size)) setBurnedSubIndex(chosen)
    else setTextTrackIndex(chosen)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan])

  // Subtitles cut for a different release of the same film run ahead of the
  // audio; this shifts the showing track's cues to meet it.
  const subtitleOffset = useSubtitleOffset({
    videoRef,
    textTrackIndex,
    itemKey: item?.Id,
    reloadKey: plan,
    positionFromBottom: settings.subtitlePosition,
  })
  const offsetStatus = subtitleOffsetStatus({ textTrackIndex, burnedSubIndex })

  /*
    ASS and SSA carry typesetting WebVTT has no way to express — absolute
    positions, fades, outlines, per-line fonts — and Jellyfin's conversion
    drops all of it. When the chosen track is one of those, libass draws the
    original file onto a canvas over the video instead.

    Everything below stays exactly as it was for every other format, and for
    ASS on a browser or a server where this cannot start: `assActive` is false
    until libass is genuinely drawing, and the <track> element keeps showing
    for as long as it is.
  */
  const assLayerRef = useRef<HTMLDivElement>(null)
  const assTrack = useMemo(
    () =>
      assTrackFor({
        subtitles: plan?.subtitles,
        textTrackIndex,
        burnedSubIndex,
        supported: browserCanRenderAss(),
        enabled: settings.assTypesetting,
      }),
    [plan, textTrackIndex, burnedSubIndex, settings.assTypesetting],
  )
  /* Whether the switch is worth showing at all: an ASS track this browser
     could draw, setting aside whether the viewer wants it. */
  const assCandidate = useMemo(
    () =>
      assTrackFor({
        subtitles: plan?.subtitles,
        textTrackIndex,
        burnedSubIndex,
        supported: browserCanRenderAss(),
        enabled: true,
      }) != null,
    [plan, textTrackIndex, burnedSubIndex],
  )

  /*
    Start libass downloading while the video is still buffering.

    Nothing here waits on it and nothing breaks if it never finishes: this
    only moves the renderer's two megabytes into the cache ahead of the
    moment somebody switches to the track, where previously that download
    began after the subtitle file had been fetched, with the episode already
    playing. Asked of the whole file rather than the selected track, so
    turning subtitles on mid-episode is instant too.
  */
  const warmWanted = assWarmWanted({
    subtitles: plan?.subtitles,
    supported: browserCanRenderAss(),
    enabled: settings.assTypesetting,
  })
  useEffect(() => {
    if (warmWanted) void warmAssRenderer()
  }, [warmWanted])

  const { active: assActive } = useAssSubtitles({
    videoRef,
    layerRef: assLayerRef,
    api,
    track: assTrack,
    itemId: item?.Id,
    mediaSourceId: plan?.mediaSource.Id ?? undefined,
    startOffsetSeconds: plan?.startOffsetSeconds ?? 0,
    subtitleOffsetMs: subtitleOffset.offsetMs,
    sizePercent: settings.subtitleSize,
    aspect,
    reloadKey: plan,
  })

  /*
    PGS is a picture, so there is no WebVTT to fall back to and never was: the
    server used to re-encode the whole video to paint these into the frames.
    Declaring the format in the device profile makes it hand over the bitmap
    stream instead, and libpgs draws it on a canvas over the video — no
    re-encode, no reload, and switching tracks is immediate.
  */
  const pgsLayerRef = useRef<HTMLDivElement>(null)
  const pgsTrack = useMemo(
    () =>
      pgsTrackFor({
        subtitles: plan?.subtitles,
        textTrackIndex,
        burnedSubIndex,
        supported: browserCanRenderPgs(),
      }),
    [plan, textTrackIndex, burnedSubIndex],
  )

  const { active: pgsActive, preparing: pgsPreparing } = usePgsSubtitles({
    videoRef,
    layerRef: pgsLayerRef,
    track: pgsTrack,
    startOffsetSeconds: plan?.startOffsetSeconds ?? 0,
    subtitleOffsetMs: subtitleOffset.offsetMs,
    aspect,
    reloadKey: plan,
    /*
      The one path back to the old behaviour. If the stream will not come down
      or the worker will not start, the server can still burn it in — slower,
      but it has never failed. Better that than a viewer who chose a subtitle
      track and got nothing.
    */
    onFailed: (index) => {
      setTextTrackIndex(null)
      reloadFrom(() => setBurnedSubIndex(index))
    },
  })

  /*
    Size multiplies a font size — through `::cue` for text, and by rewriting an
    ASS script's own sizes. Neither reaches a bitmap, so for PGS and for
    anything the server burned in the control could not do what it offered.
  */
  const sizeStatus = subtitleSizeStatus({
    textTrackIndex,
    burnedSubIndex,
    pictureTrack: pgsTrack != null,
  })

  /*
    Apply the chosen subtitle track to the <track> elements React rendered.

    `assActive` is in here because the two renderers must never both be on:
    libass is drawing the same dialogue from the original file, and leaving the
    converted cues showing underneath puts every line on screen twice.
  */
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    Array.from(v.textTracks).forEach((track) => {
      const idx = Number(track.id)
      track.mode =
        !assActive && textTrackIndex != null && idx === textTrackIndex ? 'showing' : 'disabled'
    })
  }, [textTrackIndex, plan, assActive])

  // Thumbnails for scrubbing. Absent unless the server has generated them for
  // this item, in which case the scrubber quietly shows just a timecode.
  const trickplay = useMemo(
    () => selectTrickplay(item, plan?.mediaSource.Id ?? undefined, 320),
    [item, plan],
  )

  /*
    Show the card only near the end, and only when there is somewhere to go.
    `absoluteDuration > 0` is what stops it flashing before metadata loads —
    an earlier `remaining > 0` did that too, but it also hid the card at exactly
    zero, which is the moment the countdown is supposed to advance.
  */
  const remaining = absoluteDuration - absoluteTime
  /*
    When to show it. Where the server has detected credits the card appears as
    they start, which is the moment the episode is actually over; everywhere
    else a fixed lead stands in. Both are capped, so a misdetected outro cannot
    park the card on screen for half the episode.
  */
  const upNextLead = useMemo(
    () => upNextLeadSeconds(absoluteDuration, creditsStartSeconds(segments.data)),
    [absoluteDuration, segments.data],
  )
  const upNextVisibleBase =
    Boolean(nextId) &&
    absoluteDuration > 0 &&
    remaining <= upNextLead &&
    dismissedUpNext !== item?.Id &&
    menu === 'none' &&
    !showStats

  /*
    Skip ranges. A server that has never run intro detection returns none, and
    everything below simply produces no button.
  */
  const skipTarget = segmentAt(segments.data, absoluteTime)
  const skipVisible =
    Boolean(skipTarget) &&
    dismissedSkip !== skipTarget?.key &&
    menu === 'none' &&
    !showStats &&
    // Up Next owns the end of the episode; two stacked prompts is one too many.
    !upNextVisibleBase

  const upNextVisible = upNextVisibleBase

  /*
    Marker data for the scrubber, and the same list the chapter menu jumps
    from. Chapters come with the item and are cleaned up on the way through;
    skip ranges come from the same segments the skip button uses, so the two
    always agree.
  */
  const chapterStarts = useMemo(
    () => normalizeChapters(item?.Chapters, item?.RunTimeTicks),
    [item?.Chapters, item?.RunTimeTicks],
  )
  const segmentRanges = useMemo(
    () =>
      usableSegments(segments.data).map((seg) => ({
        start: ticksToSeconds(seg.StartTicks ?? 0),
        end: ticksToSeconds(seg.EndTicks ?? 0),
      })),
    [segments.data],
  )

  skipTargetRef.current = skipTarget
  /*
    A lone marker — invariably one at zero — is what a file carrying no real
    chapters looks like, and a list whose only offer is "back to the start" is
    not worth a control in the row.
  */
  const hasChapters = chapterStarts.length > 1
  hasChaptersRef.current = hasChapters

  /*
    Auto-skip, when the viewer asked for it. Keyed on the segment so it fires
    once per range: without that, seeking back into an intro would skip it
    again and make the player feel like it was fighting you.
  */
  const autoSkippedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!skipVisible || !skipTarget) return
    if (!shouldAutoSkip(skipTarget, settings.autoSkipIntros)) return
    if (autoSkippedRef.current === skipTarget.key) return
    autoSkippedRef.current = skipTarget.key
    seekAbsolute(skipTarget.skipToSeconds)
  }, [skipVisible, skipTarget, settings.autoSkipIntros, seekAbsolute])

  /*
    Something to look at while the stream resolves. A transcode can take several
    seconds to hand over its first frame, and until then this was a black
    rectangle with a spinner on it.

    The browser drops the poster the instant a frame decodes, and puts it back
    on the `load()` in the attach effect's cleanup — so advancing an episode
    shows the next title's art rather than flashing black.

    The same art the Continue Watching row uses — that row is landscape, and
    `MediaCard` resolves landscape to exactly this pair. Matching it means the
    card you clicked and the frame it opens into show the same picture, and
    16:9 art fills a 16:9 player with no bars.

    `backdropUrl` leads with curated Thumb art before any backdrop, and only
    reaches an episode's own screenshot once nothing else exists — so this is
    still cover art in every case where the library has some.
  */
  const posterImage = useMemo(
    () => (item ? (api.backdropUrl(item, 1280) ?? api.posterUrl(item, 780) ?? undefined) : undefined),
    [api, item],
  )

  /*
    `plan` is the tell for a reload rather than a first load: it holds the
    stream that was playing until the new one resolves, so a change has one
    and an opening item does not.
  */
  const loadingMessage = playerLoadingMessage({
    burnedSubIndex,
    reloading: streamQuery.isLoading && plan != null,
    firstLoad: lookupLoading || findingCopy || (streamQuery.isLoading && plan == null),
    buffering: waiting,
    measuring: bandwidth.measuring,
  })

  /*
    What went wrong, in words meant for the person watching.

    Through `errorText`, because a failed `/PlaybackInfo` is an `ApiError`
    marked technical, and reading `e.message` straight off it put
    `POST /Items/8f1…/PlaybackInfo failed (500)` on the screen in the middle of
    a film. The strings `error` holds are already written for this screen, so
    they pass through untouched.
  */
  const queryError = lookupError ?? (retryNegotiation ? null : streamQuery.error) ?? null
  const failure =
    error ?? (queryError ? errorText(queryError, "This title could not be played.") : null)

  /*
    A way out of the dead end. `setError(null)` on its own does nothing: the
    only thing that clears it for good is the attach effect, which is keyed on
    `plan`, and nothing on this screen used to change `plan` — so one failure
    was permanent until the viewer thought to reload the page.

    Refetching is what moves it. `resolveStream` answers with a fresh object,
    which re-runs the attach effect and clears the error on the way through;
    the position comes from `resumeTargetRef`, so a retry picks up where the
    viewer was rather than at the start. When it was the item lookup that
    failed there is no stream to ask for yet, so that is what gets another go.
  */
  const retryPlayback = useCallback(() => {
    setError(null)
    if (playableId.isError) void playableId.refetch()
    else if (playableItem.isError) void playableItem.refetch()
    else void streamQuery.refetch()
  }, [playableId, playableItem, streamQuery])

  /*
    A refetch of a query that is already in error keeps `status: 'error'`, so
    `isLoading` stays false and the spinner above never appears. Without this
    the screen does not move at all between pressing Retry and the answer
    coming back, which reads as a button that does nothing.
  */
  const retrying = lookupFetching || streamQuery.isFetching

  const title = item ? displayTitle(item) : ''
  const logo = item ? api.logoUrl(item, 640) : null
  const sub = item && item.Type === 'Episode' ? `${episodeCode(item) ?? ''} · ${item.Name}` : null
  useDocumentTitle(pageTitle(item?.Name, item?.SeriesName))
  const activeSubtitle = plan?.subtitles.find(
    (s) => s.index === (burnedSubIndex ?? textTrackIndex),
  )

  return (
    <div
      className="on-media relative h-dvh w-full select-none overflow-hidden bg-black"
      /*
        Pointer events and not `onMouseMove`: a browser fires a compatibility
        `mousemove` after every touch tap, which summoned the controls again a
        fraction of a second before the tap gesture asked to hide them. They
        flickered and stayed. `pointerType` is the only thing that tells the
        two apart.
      */
      onPointerMove={(e) => (e.pointerType === 'mouse' ? nudgeActivity() : nudgeOnTouch())}
      onPointerDown={(e) => {
        if (e.pointerType !== 'mouse') nudgeOnTouch()
      }}
      style={{ cursor: showControls ? 'default' : 'none' }}
    >
      <video
        ref={videoRef}
        className={`h-full w-full ${
          aspect === 'fill' ? 'object-cover' : aspect === 'stretch' ? 'object-fill' : 'object-contain'
        }`}
        playsInline
        autoPlay
        poster={posterImage}
        /* `none`, so a double tap cannot zoom the page instead of seeking —
           and, unlike `manipulation`, so a vertical drag is not claimed by the
           browser as a pan, which cancelled the pointer stream halfway through
           the volume swipe. Nothing on this screen scrolls, so there is no
           panning to give up. */
        style={{
          touchAction: 'none',
          // iOS shows its own callout on a long press rather than firing
          // `contextmenu`, so suppressing the event is not enough there.
          WebkitTouchCallout: 'none',
        }}
        {...pressGestures.handlers}
        crossOrigin="anonymous"
      >
        {plan?.subtitles
          .filter((s) => s.url)
          .map((s) => (
            <track
              key={s.index}
              id={String(s.index)}
              kind="subtitles"
              src={s.url}
              srcLang={s.language ?? 'und'}
              label={s.label}
            />
          ))}
      </video>

      {/*
        Where libass puts its canvas, when it is drawing an ASS track.

        Empty as far as React is concerned — the canvas is created and removed
        by the hook, because `transferControlToOffscreen` may only ever be
        called once on a given element and a canvas React kept across a track
        change would refuse the second renderer. An always-empty box is also
        the one shape React will never try to reconcile a foreign child out of.

        `inset-0` over the same box as the video, so the absolute positions the
        renderer computes from the video's own offsets land where it expects.
        Pointer-events off: every gesture in this player is on the <video>.
      */}
      <div
        ref={assLayerRef}
        className="pointer-events-none absolute inset-0 overflow-hidden"
        aria-hidden
      />

      {/* The same arrangement for PGS. A separate box because the two
          renderers own their canvases independently and a track change can
          swap one without touching the other. */}
      <div ref={pgsLayerRef} className="pointer-events-none absolute inset-0" aria-hidden />

      {/*
        A PGS track is a few megabytes of pictures and arrives while the video
        keeps playing, so there is a gap where a viewer has chosen subtitles
        and nothing has appeared. Small and low, in the band subtitles occupy,
        rather than an overlay: the film is playing and covering it would be a
        worse answer than the wait.
      */}
      {pgsTrack && !pgsActive && !failure && (
        <div className="pointer-events-none absolute inset-x-0 bottom-24 flex justify-center">
          <span
            className="rounded-full bg-black/60 px-3.5 py-1.5 text-xs font-medium text-white/80 backdrop-blur"
            role="status"
          >
            {pgsWaitMessage(pgsPreparing ? PGS_PREPARING_AFTER_MS : 0)}
          </span>
        </div>
      )}

      {(lookupLoading || streamQuery.isLoading || findingCopy || waiting || bandwidth.measuring) &&
        !failure &&
        !warnConversion && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-5 bg-black/70 px-8 text-center">
          <div className="size-14 animate-spin rounded-full border-3 border-white/20 border-t-accent" />
          {/*
            Only where the wait is longer than a spinner implies. Burning in an
            image subtitle re-encodes the video, which is tens of seconds on a
            large file — unexplained, that reads as the player having hung.
          */}
          {loadingMessage && (
            <div className="max-w-sm">
              <p className="text-sm font-semibold">{loadingMessage.headline}</p>
              {loadingMessage.detail && (
                <p className="mt-1 text-xs leading-relaxed text-white/50">{loadingMessage.detail}</p>
              )}
            </div>
          )}
        </div>
      )}

      {/*
        A step-down, said out loud.

        Above the loading overlay on purpose: the drop and the reload happen
        together, so the spinner is up for the first second of this notice, and
        a picture that comes back visibly softer with no explanation is the
        thing people report as the app being broken.
      */}
      {qualityNotice && (
        <div
          key={qualityNotice.key}
          className="pointer-events-none absolute inset-x-0 bottom-28 z-30 flex justify-center px-4"
        >
          <span
            role="status"
            className="animate-[gesture-pill_140ms_ease-out] rounded-full bg-black/75 px-4 py-2 text-center text-xs font-medium text-white/90 backdrop-blur"
          >
            {qualityNotice.text}
          </span>
        </div>
      )}

      {/*
        Acknowledgement for a double tap. Deliberately on the side that was
        tapped rather than centre-screen: it confirms the gesture was read as
        "the right edge", which is the part people get wrong at first.
      */}
      {seekFlash && (
        <div
          key={seekFlash.key}
          className={`pointer-events-none absolute top-1/2 z-20 flex -translate-y-1/2 animate-[seek-flash_650ms_ease-out_forwards] items-center gap-2 rounded-full bg-black/60 px-4 py-2.5 text-sm font-semibold backdrop-blur ${
            seekFlash.zone === 'left' ? 'left-6' : 'right-6'
          }`}
        >
          <Skip10Icon className="size-6" back={seekFlash.seconds < 0} />
          {Math.abs(seekFlash.seconds)}s
        </div>
      )}

      {/*
        The live readout for a drag or a hold. Centred and held up for as long
        as the finger is down, because unlike the seek flash it reports
        something still happening — a volume swipe with no visible level is
        just the sound changing for no stated reason.
      */}
      {pressFlash && (
        <div className="pointer-events-none absolute left-1/2 top-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 animate-[gesture-pill_140ms_ease-out] items-center gap-3 rounded-full bg-black/60 px-4 py-2.5 text-sm font-semibold backdrop-blur">
          {pressFlash.kind === 'volume' ? (
            <>
              {pressFlash.level === 0 ? (
                <MuteIcon className="size-6" />
              ) : (
                <VolumeIcon className="size-6" />
              )}
              {/*
                The bar tracks the slider *position* and the number the level,
                which stop agreeing above 100%: a full bar is the top of the
                range, and the range now runs to 300%. Driving the bar off the
                level would have it overflow its own track at any boost.
              */}
              <span className="h-1 w-28 rounded-full bg-white/25">
                <span
                  className={`block h-full rounded-full ${
                    pressFlash.level > 1 ? 'bg-amber-300' : 'bg-white'
                  }`}
                  style={{ width: `${Math.round(pressFlash.position * 100)}%` }}
                />
              </span>
              <span className="w-11 text-right tabular-nums">
                {Math.round(pressFlash.level * 100)}%
              </span>
            </>
          ) : (
            <span className="tabular-nums">{pressFlash.rate}× speed</span>
          )}
        </div>
      )}

      {warnConversion && !failure && (
        <div
          role="alertdialog"
          aria-label="This title may buffer"
          className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-black/80 px-6 text-center"
        >
          <p className="max-w-lg text-lg font-semibold text-white">This will probably buffer here</p>
          <p className="max-w-lg text-sm text-white/70">
            {smallerCopy.isError
              ? 'Liteflix could not check for a smaller copy of this title.'
              : 'This title is only here in 4K.'}{' '}
            The server has to convert the 4K one for this browser as you watch. A TV app that plays 4K directly, such as Infuse on an Apple TV, will play it
            smoothly.
          </p>
          <div className="flex items-center gap-3">
            <button
              autoFocus
              onClick={leavePlayer}
              className="rounded bg-white px-5 py-2 text-sm font-semibold text-black"
            >
              Go back
            </button>
            <button
              onClick={() => setConvertAnyway(item?.Id ?? null)}
              className="rounded border border-white/30 px-5 py-2 text-sm font-semibold text-white/90 transition hover:border-white/60"
            >
              Play anyway
            </button>
          </div>
        </div>
      )}

      {/*
        `z-40`, and the chrome below is hidden while this is up. The control
        bars keep `pointer-events: auto` so their buttons stay clickable, and
        they come later in the DOM — so a dead transport bar painted over this
        message and swallowed clicks aimed at it.
      */}
      {failure && (
        /*
          `role="alert"`, because this replaces a film that was about to play
          and nothing else on the screen says so — a screen reader was told
          nothing at all, on a page whose only other content is a <video>. The
          chrome behind it is hidden, so there is also nowhere for the focus to
          be: `autoFocus` on Retry gives the keyboard somewhere to land and
          reads the panel out on arrival.
        */
        <div
          role="alert"
          className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-black/80 px-6 text-center"
        >
          <p className="max-w-lg text-white/80">{failure}</p>
          <p className="max-w-lg text-xs text-white/40">
            If this keeps happening, the Jellyfin server log will name the cause.
          </p>
          <div className="flex items-center gap-3">
            <button
              autoFocus
              onClick={retryPlayback}
              disabled={retrying}
              className="rounded bg-white px-5 py-2 text-sm font-semibold text-black disabled:opacity-60"
            >
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
            {/*
              `leavePlayer`, not `navigate(-1)`: on a link opened from a
              message there is no entry of ours behind this one, and going back
              to it loads a new document — or nothing at all. It is also what
              the back arrow in the chrome does, and these two should not
              disagree about where back is.
            */}
            <button
              onClick={leavePlayer}
              className="rounded border border-white/30 px-5 py-2 text-sm font-semibold text-white/90 transition hover:border-white/60"
            >
              Go back
            </button>
          </div>
        </div>
      )}

      {/*
        Up next. Held back until the episode is nearly over, hidden once
        dismissed, and never shown while the menus are open — the countdown
        should not appear over something the viewer is reading.
      */}
      {/*
        Sits above the control bar so it never covers the scrubber, and to the
        right where a thumb reaches it — the same corner every streaming app
        puts it, because muscle memory is the whole point.
      */}
      {skipVisible && skipTarget && (
        <div className="pointer-events-none absolute bottom-28 right-4 z-30 sm:bottom-32 sm:right-8">
          <button
            onClick={doSkip}
            onContextMenu={(e) => {
              e.preventDefault()
              setDismissedSkip(skipTarget.key)
            }}
            className="pointer-events-auto rounded bg-white/95 px-6 py-2.5 text-sm font-bold text-black shadow-2xl transition hover:bg-white"
          >
            {skipTarget.label}
          </button>
        </div>
      )}

      {upNextVisible && nextEpisode.data && (
        <UpNext
          next={nextEpisode.data}
          secondsLeft={absoluteDuration - absoluteTime}
          windowSeconds={upNextLead}
          autoplay={settings.autoplayNext && repeat !== 'one' && !sleepBlocksAutoplay}
          onPlay={() => goToId(nextId)}
          onDismiss={() => setDismissedUpNext(item?.Id ?? null)}
        />
      )}

      {sleep.status.grace && sleep.status.remainingSeconds !== null && menu === 'none' && (
        <SleepPrompt secondsLeft={sleep.status.remainingSeconds} onExtend={sleep.extend} />
      )}

      {showStats && plan && (
        <StatsPanel
          plan={plan}
          video={videoRef.current}
          selectedAudioIndex={audioIndex}
          bufferedAhead={Math.max(0, buffered - currentTime)}
          ceiling={
            auto
              ? `Auto · ${effectiveBitrate ? formatMbps(effectiveBitrate) : bandwidth.measuring ? 'measuring' : 'original'}${
                  autoDrop != null ? ' (lowered)' : measuredBitrate != null ? ' (measured)' : ''
                }`
              : formatMbps(chosen)
          }
          segments={segments.data}
          onClose={() => setShowStats(false)}
        />
      )}

      {/* ----------------------------------------------------------- chrome */}
      <div
        ref={chromeRef}
        /*
          `invisible` and not just `opacity-0`: the bars keep `pointer-events:
          auto` so their buttons stay clickable, which meant a hidden control
          bar was still swallowing taps aimed at the video behind it — the
          bottom one covers the whole thumb-rest of a phone screen. Visibility
          transitions discretely, so it holds until the fade finishes.
        */
        className={`pointer-events-none absolute inset-0 flex flex-col justify-between transition-[opacity,visibility] duration-300 ${
          showControls && !failure ? 'visible opacity-100' : 'invisible opacity-0'
        }`}
      >
        <div className="pointer-events-auto bg-gradient-to-b from-black/80 to-transparent px-4 pb-16 pt-4 sm:px-8">
          <div className="flex items-start gap-4">
            <button
              onClick={leavePlayer}
              aria-label="Back"
              className="rounded-full p-2 transition hover:bg-white/10"
            >
              <BackIcon className="size-7" />
            </button>
            <div className="min-w-0">
              {/*
                The show's own logo where there is one, which is the version of
                this title the programme itself chose. `logoUrl` already knows
                an episode's belongs to its series.

                `logoFailed` rather than trusting the tag: the tag is a promise
                that an image exists and this server has been known to keep one
                pointing at a zero-byte file, which would leave the header
                blank — the same failure `UserAvatar` carries a guard for.
              */}
              {logo && !logoFailed ? (
                <img
                  src={logo}
                  alt={title}
                  onError={() => setLogoFailed(true)}
                  decoding="async"
                  className="max-h-9 w-auto max-w-[min(100%,20rem)] object-contain object-left drop-shadow-lg sm:max-h-12"
                />
              ) : (
                <h1 className="truncate text-lg font-semibold sm:text-2xl">{title}</h1>
              )}
              {sub && <p className="truncate text-sm text-white/60">{sub}</p>}
            </div>

            {/*
                A queue is not always a shuffle any more — a playlist writes one
                in its own order — and a badge claiming to shuffle a list
                someone ordered by hand is worse than no badge.

                "Playlist", not "Queue": a queue is a word for the thing in the
                code, and the only thing that writes an unshuffled one is a
                playlist. The tooltip has to name the playlist too, because
                "return to episode order" means nothing about a list of films.
            */}
            {shuffle && (
              <button
                onClick={() => {
                  clearQueue()
                  setQueueRevision((n) => n + 1)
                }}
                title={
                  queue?.shuffled
                    ? 'Stop shuffling and return to episode order'
                    : 'Stop playing through this playlist'
                }
                className="ml-auto shrink-0 rounded-full border border-accent/50 px-3 py-1.5 text-[11px] font-medium text-accent transition hover:bg-accent/10"
              >
                {queue?.shuffled ? 'Shuffling' : 'Playlist'} {shuffle.position}/{shuffle.total} ·
                stop
              </button>
            )}
          </div>
        </div>

        <div className="pointer-events-auto bg-gradient-to-t from-black/90 via-black/50 to-transparent px-4 pb-5 pt-16 sm:px-8">
          <Scrubber
            current={absoluteTime}
            duration={absoluteDuration}
            buffered={buffered + offset}
            onSeek={seekAbsolute}
            // Up and Down are stopped before they reach the window handler, so
            // the bar has to keep the chrome awake itself on those two.
            onActivity={nudgeActivity}
            chapters={chapterStarts}
            ranges={segmentRanges}
            preview={
              item?.Id && trickplay
                ? (seconds) =>
                    trickplaySprite(api, item.Id!, trickplay, seconds, plan?.mediaSource.Id ?? undefined)
                : undefined
            }
          />

          <div className="mt-2 flex items-center gap-1 sm:gap-2.5">
            {previousId && (
              <IconButton onClick={() => goToId(previousId)} label="Previous episode">
                <NextTrackIcon className="size-6" back />
              </IconButton>
            )}
            <IconButton onClick={() => seekBy(-10)} label="Back 10 seconds">
              <Skip10Icon className="size-7" back />
            </IconButton>
            {/* Play sits between the two skips — the seek pair reads as a unit
                around it, the way most players lay this row out. */}
            <IconButton onClick={togglePlay} label={paused ? 'Play' : 'Pause'}>
              {paused ? <PlayIcon className="size-7" /> : <PauseIcon className="size-7" />}
            </IconButton>
            <IconButton onClick={() => seekBy(10)} label="Forward 10 seconds">
              <Skip10Icon className="size-7" />
            </IconButton>
            {nextId && (
              <IconButton onClick={() => goToId(nextId)} label="Next episode">
                <NextTrackIcon className="size-6" />
              </IconButton>
            )}

            <div className="group/vol flex items-center gap-2">
              <IconButton
                onClick={() => {
                  const v = videoRef.current
                  if (v) v.muted = !v.muted
                }}
                label={muted ? 'Unmute' : 'Mute'}
              >
                {muted || volume === 0 ? (
                  <MuteIcon className="size-7" />
                ) : (
                  <VolumeIcon className="size-7" />
                )}
              </IconButton>
              <input
                type="range"
                min={0}
                max={1}
                step={SLIDER_STEP}
                value={levelPosition}
                onChange={(e) => setLevel(levelForPosition(Number(e.target.value)))}
                aria-label="Volume"
                aria-valuetext={formatLevel(level)}
                title={
                  boost.unavailableReason === 'casting'
                    ? 'Volume — the device you are casting to sets its own'
                    : boost.unavailableReason === 'unsupported'
                      ? 'Volume — boost is not available for this stream'
                      : 'Volume — drag past 100% to boost quiet dialogue'
                }
                /* Focus has to open it too: a zero-width invisible slider is
                   still in the tab order, so without this the keyboard lands
                   on a control nobody can see it is on. */
                className="scrubber h-1 w-0 rounded-full bg-white/25 opacity-0 transition-all duration-200 focus-visible:w-28 focus-visible:opacity-100 group-hover/vol:w-28 group-hover/vol:opacity-100"
                /* The track changes colour past the 100% mark so the boost
                   range reads as somewhere you have gone, not as more of the
                   same slider. */
                style={{
                  backgroundImage: `linear-gradient(to right, #fff ${Math.min(levelPosition, UNITY_POSITION) * 100}%, var(--color-accent) ${Math.min(levelPosition, UNITY_POSITION) * 100}%, var(--color-accent) ${levelPosition * 100}%, rgba(255,255,255,0.25) ${levelPosition * 100}%)`,
                }}
              />
              {/* Shown whether or not the slider is (it only appears on hover),
                  because audio that is 2.4× the file's own level is worth
                  knowing about before wondering why the next episode is loud. */}
              {isBoosted(level) && (
                <span className="rounded-sm bg-accent px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-white">
                  {formatLevel(level)}
                </span>
              )}
            </div>

            <span className="ml-1 hidden text-xs tabular-nums text-white/70 sm:inline sm:text-sm">
              {formatTimecode(absoluteTime)}{' '}
              <span className="text-white/35">/ {formatTimecode(absoluteDuration)}</span>
            </span>

            <div className="ml-auto flex items-center gap-1 sm:gap-2">
              <IconButton
                onClick={() => setRepeat(repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off')}
                label={`Repeat: ${repeat}`}
                active={repeat !== 'off'}
              >
                <RepeatIcon className="size-6" one={repeat === 'one'} />
              </IconButton>

              {pip.supported && (
                <IconButton
                  onClick={pip.toggle}
                  label={pip.active ? 'Exit picture in picture' : 'Picture in picture'}
                  active={pip.active}
                >
                  <PipIcon className="size-6" active={pip.active} />
                </IconButton>
              )}

              {castAvailable && (
                <IconButton
                  onClick={() => videoRef.current?.remote?.prompt().catch(() => {})}
                  label="Cast to a device"
                >
                  <CastIcon className="size-6" />
                </IconButton>
              )}

              <SyncPlayMenu />

              {/* Only worth a button when there is a queue to argue with —
                  in episode order the "queue" is just the season. */}
              {queue && (
                <div className="relative">
                  <IconButton
                    onClick={() => setMenu(menu === 'queue' ? 'none' : 'queue')}
                    label="Queue"
                    active={menu === 'queue'}
                  >
                    <QueueIcon className="size-6" />
                  </IconButton>
                  {menu === 'queue' && (
                    <QueuePanel
                      queue={queue}
                      currentId={item?.Id ?? undefined}
                      onEdited={() => setQueueRevision((n) => n + 1)}
                      onPlay={goToId}
                      onClose={() => setMenu('none')}
                    />
                  )}
                </div>
              )}

              {/* Only where there are chapters: plenty of libraries carry
                  none, and a button that opens onto an empty list is worse
                  than no button at all. */}
              {hasChapters && (
                <div className="relative">
                  <IconButton
                    onClick={() => setMenu(menu === 'chapters' ? 'none' : 'chapters')}
                    label="Chapters"
                  >
                    <ChaptersIcon className="size-6" />
                  </IconButton>
                  {menu === 'chapters' && (
                    <Popover onClose={() => setMenu('none')} wide>
                      <MenuGroup title="Chapters">
                        <ChapterList
                          chapters={chapterStarts}
                          activeIndex={chapterIndexAt(chapterStarts, absoluteTime)}
                          preview={
                            item?.Id && trickplay
                              ? (seconds) =>
                                  trickplaySprite(
                                    api,
                                    item.Id!,
                                    trickplay,
                                    seconds,
                                    plan?.mediaSource.Id ?? undefined,
                                  )
                              : undefined
                          }
                          onSelect={(seconds) => {
                            seekAbsolute(seconds)
                            setMenu('none')
                          }}
                        />
                      </MenuGroup>
                    </Popover>
                  )}
                </div>
              )}

              <div className="relative">
                <IconButton
                  onClick={() => setMenu(menu === 'subtitles' ? 'none' : 'subtitles')}
                  label="Subtitles and audio"
                  active={textTrackIndex !== null || burnedSubIndex != null}
                >
                  <SubtitlesIcon className="size-7" />
                </IconButton>
                {menu === 'subtitles' && (
                  <Popover onClose={() => setMenu('none')}>
                    <MenuGroup title="Subtitles">
                      <MenuItem
                        active={textTrackIndex === null && burnedSubIndex == null}
                        onClick={() => {
                          setTextTrackIndex(null)
                          if (burnedSubIndex != null) reloadFrom(() => setBurnedSubIndex(undefined))
                          // Off is a choice, and the one most worth keeping:
                          // having it undone every episode is the same
                          // complaint from the other side.
                          rememberSubtitleChoice(subtitleMemoryKey(item), choiceFor(null))
                          setMenu('none')
                        }}
                      >
                        Off
                      </MenuItem>
                      {plan?.subtitles.length === 0 && <MenuEmpty>No subtitle tracks</MenuEmpty>}
                      {plan?.subtitles.map((s) => (
                        <MenuItem
                          key={s.index}
                          active={(burnedSubIndex ?? textTrackIndex) === s.index}
                          onClick={() => {
                            /*
                              Anything Liteflix can draw itself swaps client-side
                              with no reload. What is left goes back to the
                              server: VOBSUB always, and a PGS track out of a
                              file too big to extract in reasonable time —
                              `subtitleNeedsBurnIn` has the measurements.
                            */
                            if (subtitleNeedsBurnIn(s, plan?.mediaSource.Size)) {
                              setTextTrackIndex(null)
                              reloadFrom(() => setBurnedSubIndex(s.index))
                            } else {
                              if (burnedSubIndex != null)
                                reloadFrom(() => setBurnedSubIndex(undefined))
                              setTextTrackIndex(s.index)
                            }
                            rememberSubtitleChoice(subtitleMemoryKey(item), choiceFor(s))
                            setMenu('none')
                          }}
                          hint={subtitleNeedsBurnIn(s, plan?.mediaSource.Size) ? 'burn-in' : undefined}
                        >
                          {s.label}
                        </MenuItem>
                      ))}
                    </MenuGroup>

                    {offsetStatus.kind !== 'off' && (
                      <MenuGroup title="Subtitle delay">
                        {offsetStatus.kind === 'burned-in' ? (
                          <MenuEmpty>{offsetStatus.reason}</MenuEmpty>
                        ) : (
                          <div className="flex items-center gap-2 px-3 py-1.5">
                            <StepButton
                              label="Show subtitles earlier"
                              onClick={() => subtitleOffset.nudge(-1)}
                            >
                              −
                            </StepButton>
                            <span className="min-w-14 text-center text-sm tabular-nums text-white/80">
                              {formatOffset(subtitleOffset.offsetMs)}
                            </span>
                            <StepButton
                              label="Show subtitles later"
                              onClick={() => subtitleOffset.nudge(1)}
                            >
                              +
                            </StepButton>
                            <button
                              onClick={subtitleOffset.reset}
                              disabled={subtitleOffset.offsetMs === 0}
                              className="ml-auto rounded px-2 py-1 text-xs text-white/60 transition hover:bg-white/8 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
                            >
                              Reset
                            </button>
                          </div>
                        )}
                      </MenuGroup>
                    )}

                    {/*
                      Size lived only in Settings, which is the wrong place to
                      put it: you find out subtitles are too small while
                      watching, and leaving the player to fix it means leaving
                      the thing you were judging it against.
                    */}
                    {/*
                      Offered wherever an ASS track is showing, because the
                      reasons to turn it off are all noticed while watching:
                      a sign that will not follow a cropped picture, or a
                      device struggling with the canvas.
                    */}
                    {assCandidate && (
                      <MenuGroup title="Typesetting">
                        <MenuItem
                          active={settings.assTypesetting}
                          hint={
                            settings.assTypesetting
                              ? 'Signs and captions are drawn where they were placed.'
                              : 'Plain text, positioned by the player.'
                          }
                          onClick={() => setSetting('assTypesetting', !settings.assTypesetting)}
                        >
                          Keep the original typesetting
                        </MenuItem>
                      </MenuGroup>
                    )}

                    {sizeStatus.kind !== 'off' && (
                      <MenuGroup title="Subtitle size">
                        {sizeStatus.kind === 'fixed' ? (
                          <MenuEmpty>{sizeStatus.reason}</MenuEmpty>
                        ) : (
                          <>
                      <div className="flex items-center gap-2 px-3 py-1.5">
                        <StepButton
                          label="Smaller subtitles"
                          onClick={() => setSubtitleSize(settings.subtitleSize - SUBTITLE_SIZE_STEP)}
                        >
                          −
                        </StepButton>
                        <span className="min-w-14 text-center text-sm tabular-nums text-white/80">
                          {settings.subtitleSize}%
                        </span>
                        <StepButton
                          label="Larger subtitles"
                          onClick={() => setSubtitleSize(settings.subtitleSize + SUBTITLE_SIZE_STEP)}
                        >
                          +
                        </StepButton>
                        <button
                          onClick={() => setSubtitleSize(DEFAULT_SUBTITLE_SIZE)}
                          disabled={settings.subtitleSize === DEFAULT_SUBTITLE_SIZE}
                          className="ml-auto rounded px-2 py-1 text-xs text-white/60 transition hover:bg-white/8 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
                        >
                          Reset
                        </button>
                      </div>
                      {assActive && (
                        /*
                          Said out loud because it is not what the number means
                          on any other track. This file specifies its own sizes
                          and its own colours; the percentage multiplies the
                          former, and nothing here can honestly claim the
                          latter — so the colour and background settings do not
                          apply, and pretending they did would be worse than
                          saying so.
                        */
                        <MenuEmpty>
                          Scales this track’s own typesetting. Its colours come from the
                          subtitle file.
                        </MenuEmpty>
                      )}
                          </>
                        )}
                      </MenuGroup>
                    )}

                    <MenuGroup title="Audio">
                      {plan?.audio.length === 0 && <MenuEmpty>No audio tracks</MenuEmpty>}
                      {plan?.audio.map((a) => {
                        const selected =
                          audioIndex != null ? audioIndex === a.index : a.isDefault
                        return (
                          <MenuItem
                            key={a.index}
                            active={selected}
                            onClick={() => {
                              reloadFrom(() => setAudioIndex(a.index))
                              setMenu('none')
                            }}
                            hint={a.channels ? `${a.channels}ch` : undefined}
                          >
                            {a.label}
                          </MenuItem>
                        )
                      })}
                    </MenuGroup>
                  </Popover>
                )}
              </div>

              <div className="relative">
                <IconButton
                  onClick={() => setMenu(menu === 'settings' ? 'none' : 'settings')}
                  label="Playback settings"
                >
                  <GearIcon className="size-6" />
                </IconButton>
                {menu === 'settings' && (
                  <Popover onClose={() => setMenu('none')}>
                    <MenuGroup title="Speed">
                      <div className="flex flex-wrap gap-1 px-3 py-1.5">
                        {SPEEDS.map((s) => (
                          <button
                            key={s}
                            onClick={() => setSpeed(s)}
                            className={`rounded px-2 py-1 text-xs tabular-nums transition ${
                              speed === s
                                ? 'bg-accent text-white'
                                : 'bg-white/8 text-white/70 hover:bg-white/15'
                            }`}
                          >
                            {s}×
                          </button>
                        ))}
                      </div>
                    </MenuGroup>

                    {/*
                        Auto shows the figure it measured, and `active` tracks
                        the *choice* rather than the resolved ceiling: with the
                        ceiling, Auto on a 6 Mbps line would put the tick on
                        the 6 Mbps rung and claim a choice nobody made.
                     */}
                    <MenuGroup title="Quality">
                      <MenuItem
                        active={auto}
                        onClick={() => {
                          reloadFrom(() => {
                            setAutoDrop(null)
                            setBitrateOverride(0)
                          })
                        }}
                        hint={
                          auto && autoDrop != null
                            ? 'Lowered after buffering'
                            : capped && !bandwidth.measured && bandwidth.bps != null
                              ? 'Estimated — the speed test did not answer'
                              : undefined
                        }
                      >
                        {autoQualityLabel(auto ? effectiveBitrate || null : null, bandwidth.measuring)}
                      </MenuItem>
                      {BITRATE_OPTIONS.filter((o) => o.value > 0).map((o) => (
                        <MenuItem
                          key={o.value}
                          active={!auto && chosen === o.value}
                          onClick={() => {
                            reloadFrom(() => {
                              setAutoDrop(null)
                              setBitrateOverride(o.value)
                            })
                          }}
                        >
                          {o.label}
                        </MenuItem>
                      ))}
                    </MenuGroup>

                    <MenuGroup title="Aspect ratio">
                      {ASPECTS.map((a) => (
                        <MenuItem
                          key={a.value}
                          active={aspect === a.value}
                          onClick={() => setAspect(a.value)}
                          hint={a.hint}
                        >
                          {a.label}
                        </MenuItem>
                      ))}
                    </MenuGroup>

                    {/* The remaining time rides on the active choice, so the
                        menu answers "how long have I got?" without a second
                        trip, and "Off" is always there to call it all off. */}
                    <MenuGroup title="Sleep timer">
                      <MenuItem active={!sleep.timer} onClick={sleep.cancel}>
                        Off
                      </MenuItem>
                      {SLEEP_DURATIONS_MINUTES.map((minutes) => {
                        const active =
                          sleep.timer?.kind === 'duration' && sleep.timer.minutes === minutes
                        return (
                          <MenuItem
                            key={minutes}
                            active={active}
                            onClick={() => sleep.startDuration(minutes)}
                            hint={active ? (sleep.status.label ?? undefined) : undefined}
                          >
                            {minutes} minutes
                          </MenuItem>
                        )
                      })}
                      <MenuItem
                        active={sleep.timer?.kind === 'episode'}
                        onClick={sleep.startEpisode}
                        hint={
                          sleep.timer?.kind === 'episode'
                            ? (sleep.status.label ?? 'armed')
                            : undefined
                        }
                      >
                        End of episode
                      </MenuItem>
                    </MenuGroup>

                    <MenuGroup title="Info">
                      <MenuItem
                        active={showStats}
                        onClick={() => {
                          setShowStats((v) => !v)
                          setMenu('none')
                        }}
                      >
                        Playback info
                      </MenuItem>
                    </MenuGroup>
                  </Popover>
                )}
              </div>

              <IconButton
                onClick={toggleFullscreen}
                label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
              >
                {fullscreen ? (
                  <ExitFullscreenIcon className="size-7" />
                ) : (
                  <FullscreenIcon className="size-7" />
                )}
              </IconButton>
            </div>
          </div>

          {/* Quiet status line, so the active choices are visible without a menu. */}
          <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[11px] text-white/35">
            {speed !== 1 && <span>{speed}× speed</span>}
            {activeSubtitle && <span>Subtitles: {activeSubtitle.label}</span>}
            {subtitleOffset.offsetMs !== 0 && (
              <span>Subtitle delay {formatOffset(subtitleOffset.offsetMs)}</span>
            )}
            {repeat !== 'off' && <span>Repeat {repeat}</span>}
            {aspect !== 'fit' && <span>{aspect}</span>}
            {sleep.status.active && (
              <span>Sleep {sleep.status.label ?? 'end of episode'}</span>
            )}
          </p>
        </div>
      </div>
    </div>
  )
}

// -------------------------------------------------------------- sub-components

function IconButton({
  onClick,
  label,
  active,
  children,
}: {
  onClick: () => void
  label: string
  active?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`rounded-full p-1.5 transition hover:scale-110 hover:text-white ${
        active ? 'text-accent' : 'text-white/90'
      }`}
    >
      {children}
    </button>
  )
}

function Popover({
  onClose,
  wide,
  children,
}: {
  onClose: () => void
  /** For rows carrying a thumbnail, which 16rem of menu cannot hold. */
  wide?: boolean
  children: React.ReactNode
}) {
  /*
    Not a dialog: the video behind is still playing and still takes every
    gesture, so trapping a keyboard in here would be a lie about what is
    reachable. Escape and a click anywhere are both ways out.
  */
  useDismissOnEscape(onClose)

  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div
        className={`absolute bottom-full right-0 z-20 mb-3 max-h-[60vh] overflow-y-auto rounded-lg border border-white/10 bg-black/95 py-1.5 backdrop-blur ${
          wide ? 'w-72' : 'w-64'
        }`}
      >
        {children}
      </div>
    </>
  )
}

function MenuGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-b border-white/8 py-1 last:border-b-0">
      <p className="px-3 py-1 text-[11px] uppercase tracking-wide text-white/35">{title}</p>
      {children}
    </div>
  )
}

function MenuItem({
  active,
  hint,
  onClick,
  children,
}: {
  active: boolean
  hint?: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition hover:bg-white/8 ${
        active ? 'text-white' : 'text-white/65'
      }`}
    >
      <span className={`size-1.5 shrink-0 rounded-full ${active ? 'bg-accent' : 'bg-transparent'}`} />
      <span className="truncate">{children}</span>
      {hint && <span className="ml-auto shrink-0 text-[10px] text-white/30">{hint}</span>}
    </button>
  )
}

/** A repeat-press control, so nudging an offset does not close the menu. */
function StepButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      className="size-7 shrink-0 rounded bg-white/8 text-sm leading-none text-white/80 transition hover:bg-white/15 hover:text-white"
    >
      {children}
    </button>
  )
}

function MenuEmpty({ children }: { children: React.ReactNode }) {
  return <p className="px-3 py-1.5 text-sm text-white/30">{children}</p>
}

function StatsPanel({
  plan,
  video,
  selectedAudioIndex,
  bufferedAhead,
  ceiling,
  segments,
  onClose,
}: {
  plan: StreamPlan
  video: HTMLVideoElement | null
  selectedAudioIndex?: number
  bufferedAhead: number
  /** The ceiling asked for, and where it came from. */
  ceiling: string
  segments?: MediaSegment[]
  onClose: () => void
}) {
  const source = plan.mediaSource
  const videoStream = source.MediaStreams?.find((s) => s.Type === 'Video')
  const audioStreams = source.MediaStreams?.filter((s) => s.Type === 'Audio') ?? []
  // Report the track actually playing, not just the first one listed.
  const audioStream =
    (selectedAudioIndex != null
      ? audioStreams.find((s) => s.Index === selectedAudioIndex)
      : audioStreams.find((s) => s.IsDefault)) ?? audioStreams[0]
  const quality = video?.getVideoPlaybackQuality?.()

  // The server doesn't return transcode reasons on the media source; it encodes
  // them into the transcoding URL it hands back.
  const reasons = useMemo(() => {
    if (!source.TranscodingUrl) return []
    const query = source.TranscodingUrl.split('?')[1]
    if (!query) return []
    const raw = new URLSearchParams(query).get('TranscodeReasons')
    return raw ? raw.split(',').filter(Boolean) : []
  }, [source])

  const rows: [string, string | undefined][] = [
    ['Play method', plan.playMethod],
    ['Container', source.Container ?? undefined],
    [
      'Video',
      videoStream
        ? [videoStream.Codec?.toUpperCase(), videoStream.DisplayTitle].filter(Boolean).join(' · ')
        : undefined,
    ],
    [
      'Resolution',
      videoStream?.Width && videoStream.Height
        ? `${videoStream.Width}×${videoStream.Height}`
        : undefined,
    ],
    [
      'Video bitrate',
      videoStream?.BitRate ? `${(videoStream.BitRate / 1_000_000).toFixed(1)} Mbps` : undefined,
    ],
    [
      'Audio',
      audioStream
        ? [audioStream.Codec?.toUpperCase(), audioStream.Channels && `${audioStream.Channels}ch`]
            .filter(Boolean)
            .join(' · ')
        : undefined,
    ],
    ['Size', source.Size ? `${(source.Size / 1_000_000_000).toFixed(2)} GB` : undefined],
    ['Buffered ahead', `${bufferedAhead.toFixed(1)}s`],
    /*
      What was *asked for*, next to the bitrate that came back. The pair is the
      whole diagnosis for buffering: a video bitrate above the ceiling means
      the server direct-played past the request, and one well under it means
      the ceiling is not what is hurting.
    */
    ['Quality ceiling', ceiling],
    [
      'Dropped frames',
      quality ? `${quality.droppedVideoFrames} / ${quality.totalVideoFrames}` : undefined,
    ],
    ['Play session', plan.playSessionId?.slice(0, 12)],
  ]

  /*
    Whether anything has scanned this item for intros. Without this line a
    missing Skip button is indistinguishable from a library that no detection
    plugin has ever looked at, and there is nowhere else to find out.
  */
  rows.push([
    'Skip ranges',
    segments?.length
      ? segments
          .map((seg) => `${seg.Type ?? 'Segment'} @ ${formatTimecode((seg.StartTicks ?? 0) / 10_000_000)}`)
          .join(', ')
      : 'none — needs an intro-detection plugin',
  ])

  return (
    <div className="absolute right-4 top-20 z-30 w-80 rounded-lg border border-white/10 bg-black/90 p-4 text-xs backdrop-blur sm:right-8">
      <div className="mb-2 flex items-center justify-between">
        <p className="font-semibold uppercase tracking-wide text-white/70">Playback info</p>
        <button onClick={onClose} aria-label="Close playback info" className="text-white/40 hover:text-white">
          ✕
        </button>
      </div>
      <dl className="space-y-1">
        {rows
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k} className="flex gap-3">
              <dt className="w-28 shrink-0 text-white/40">{k}</dt>
              <dd className="min-w-0 flex-1 truncate text-white/85">{v}</dd>
            </div>
          ))}
      </dl>
      {reasons.length > 0 && (
        <p className="mt-2 border-t border-white/10 pt-2 text-[11px] text-amber-300/80">
          Transcoding because: {reasons.join(', ')}
        </p>
      )}
    </div>
  )
}
