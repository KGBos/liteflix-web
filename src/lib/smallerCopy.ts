import type { BaseItemDto, MediaSourceInfo, MediaStream } from '@jellyfin/sdk/lib/generated-client/models'
import type { JellyfinApi } from './api'
import type { StreamPlan } from './playback'

/**
 * Playing the 1080p copy of a title when the 4K one is more than the server
 * can convert.
 *
 * A 4K file the browser can decode is copied to it as it is, which costs the
 * server nothing. One it cannot decode, or one that is over the bitrate
 * ceiling, has to be re-encoded live, and a small server does that at a
 * fraction of playback speed: the film buffers for ever, at any quality.
 *
 * Libraries that keep 4K apart hold the same film twice, as two items with no
 * link between them but the ids of the databases they were matched against.
 * That is what this looks for.
 */

/**
 * The reasons Jellyfin gives for a stream that mean the *picture* is encoded.
 * The rest (container, audio) are a remux or an audio conversion, both cheap.
 */
const PICTURE_REASONS = new Set([
  'ContainerBitrateExceedsLimit',
  'VideoBitrateNotSupported',
  'VideoCodecNotSupported',
  'VideoProfileNotSupported',
  'VideoLevelNotSupported',
  'VideoResolutionNotSupported',
  'VideoBitDepthNotSupported',
  'VideoFramerateNotSupported',
  'VideoRangeTypeNotSupported',
  'RefFramesNotSupported',
  'AnamorphicVideoNotSupported',
  'InterlacedVideoNotSupported',
])

const videoOf = (source?: MediaSourceInfo | null): MediaStream | undefined =>
  source?.MediaStreams?.find((s) => s.Type === 'Video')

/** Wider or taller than 1080p. Either will do: a 2.39:1 film is 3840x1600. */
export function isAbove1080p(source?: MediaSourceInfo | null): boolean {
  const video = videoOf(source)
  return (video?.Width ?? 0) > 1920 || (video?.Height ?? 0) > 1088
}

/** Whether this plan has the server re-encoding the picture. */
export function convertsPicture(plan: StreamPlan, burnsSubtitles = false): boolean {
  if (plan.playMethod !== 'Transcode') return false
  if (burnsSubtitles) return true
  let reasons: string
  try {
    reasons = new URL(plan.url).searchParams.get('TranscodeReasons') ?? ''
  } catch {
    return false
  }
  return reasons.split(',').some((reason) => PICTURE_REASONS.has(reason.trim()))
}

/** Whether that picture is above 1080p. */
export function convertsLargePicture(plan: StreamPlan, burnsSubtitles = false): boolean {
  return isAbove1080p(plan.mediaSource) && convertsPicture(plan, burnsSubtitles)
}

/**
 * Whether Auto may ask for less than the original.
 *
 * Anything less has to be encoded live. liteflix-server does that at about half
 * the speed a 1080p film plays, and one viewer's conversion takes all of it. So
 * a ceiling only helps where it leads to a smaller copy. Without one, the
 * original buffers no worse on a slow connection, and the server stays free
 * for everyone else.
 */
export function mayLowerQuality(item?: BaseItemDto | null, sourceId?: string): boolean {
  const sources = item?.MediaSources ?? []
  return isAbove1080p(sources.find((source) => source.Id === sourceId) ?? sources[0])
}

/**
 * Which of a stream's variants have the server re-encode the picture.
 *
 * For an HDR file it can copy, Jellyfin lists a second variant converted to
 * SDR, for players that cannot show HDR. The reasons above say nothing of it,
 * and a player left to choose takes it: it prefers SDR, and H.264.
 */
export function convertedVariants(urls: string[]): number[] {
  return urls.flatMap((url, index) =>
    /[?&]AllowVideoStreamCopy=false(?:&|$)/i.test(url) ? [index] : [],
  )
}

const ID_PROVIDERS = ['Tmdb', 'Imdb', 'Tvdb'] as const

/** The same title according to any database both were matched against. */
export function isSameTitle(a: BaseItemDto, b: BaseItemDto): boolean {
  return ID_PROVIDERS.some((provider) => {
    const id = a.ProviderIds?.[provider]
    return Boolean(id) && id === b.ProviderIds?.[provider]
  })
}

/** The copy to play out of several: the one browsers decode, then the sharpest. */
export function pickSmallerCopy(copies: BaseItemDto[]): BaseItemDto | null {
  const usable = copies.filter((copy) => {
    const source = copy.MediaSources?.[0]
    // A 3D file is the same film to a database and unwatchable to a viewer.
    return copy.Id && videoOf(source) && !isAbove1080p(source) && !source?.Video3DFormat
  })
  const rank = (copy: BaseItemDto) => {
    const video = videoOf(copy.MediaSources?.[0])
    return (video?.Codec === 'h264' ? 1_000_000 : 0) + (video?.Width ?? 0)
  }
  return usable.sort((a, b) => rank(b) - rank(a))[0] ?? null
}

async function sameTitles(api: JellyfinApi, item: BaseItemDto): Promise<BaseItemDto[]> {
  if (!item.Name || !item.Type) return []
  const found = await api.items({
    searchTerm: item.Name,
    includeItemTypes: [item.Type],
    recursive: true,
    fields: ['ProviderIds', 'MediaSources'],
    limit: 50,
  })
  return (found.Items ?? []).filter((other) => other.Id !== item.Id && isSameTitle(item, other))
}

/** The same film or episode at 1080p or below, or null when there is none. */
export async function findSmallerCopy(
  api: JellyfinApi,
  item: BaseItemDto,
): Promise<BaseItemDto | null> {
  if (item.Type === 'Movie') return pickSmallerCopy(await sameTitles(api, item))

  if (item.Type === 'Episode' && item.SeriesId && item.IndexNumber != null) {
    const shows = await sameTitles(api, await api.item(item.SeriesId))
    const lists = await Promise.all(shows.map((show) => api.episodes(show.Id!)))
    return pickSmallerCopy(
      lists
        .flatMap((list) => list.Items ?? [])
        .filter(
          (episode) =>
            episode.IndexNumber === item.IndexNumber &&
            episode.ParentIndexNumber === item.ParentIndexNumber,
        ),
    )
  }

  return null
}

/**
 * The resume point, in ticks, of whichever copy was watched last.
 *
 * The server keeps one per copy, so opening the 4K copy after watching the
 * 1080p one would otherwise go back to where the 4K one was left.
 */
export function latestPosition(opened: BaseItemDto, copy: BaseItemDto): number {
  const watched = (item: BaseItemDto) => Date.parse(item.UserData?.LastPlayedDate ?? '') || 0
  const latest = watched(copy) > watched(opened) ? copy : opened
  return latest.UserData?.PlaybackPositionTicks ?? 0
}

/**
 * The track in the other copy that matches a chosen one.
 *
 * Track numbers mean nothing across two files, so the language is what carries
 * over. Undefined when the other file has nothing in that language, or already
 * starts with it: naming its default track would cost it direct play.
 */
export function matchingTrack(
  type: 'Audio' | 'Subtitle',
  index: number | undefined,
  from?: MediaSourceInfo | null,
  to?: MediaSourceInfo | null,
): number | undefined {
  const tracks = (source?: MediaSourceInfo | null) =>
    (source?.MediaStreams ?? []).filter((s) => s.Type === type)
  const chosen = tracks(from).find((s) => s.Index === index)
  if (index == null || !chosen?.Language) return undefined

  const options = tracks(to)
  const sameLanguage = options.filter((s) => s.Language === chosen.Language)
  if (type === 'Audio') {
    const opening = options.find((s) => s.IsDefault) ?? options[0]
    if (opening?.Language === chosen.Language) return undefined
  }
  const match =
    sameLanguage.find((s) => Boolean(s.IsForced) === Boolean(chosen.IsForced)) ?? sameLanguage[0]
  return match?.Index ?? undefined
}
