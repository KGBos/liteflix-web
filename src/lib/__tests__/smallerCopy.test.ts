import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BaseItemDto, MediaSourceInfo } from '@jellyfin/sdk/lib/generated-client/models'
import type { JellyfinApi } from '../api'
import type { StreamPlan } from '../playback'
import { nextInQueue, queueFor, replaceInQueue, startQueue } from '../queue'
import {
  convertedVariants,
  convertsLargePicture,
  findSmallerCopy,
  isAbove1080p,
  latestPosition,
  matchingTrack,
  mayLowerQuality,
  pickSmallerCopy,
} from '../smallerCopy'

const source = (width: number, height: number, extra: object = {}): MediaSourceInfo =>
  ({
    Id: 'src',
    MediaStreams: [{ Type: 'Video', Width: width, Height: height, Codec: 'h264', ...extra }],
  }) as MediaSourceInfo

const plan = (reasons: string, media = source(3840, 1600)): StreamPlan =>
  ({
    url: `http://jf/videos/a/master.m3u8?ApiKey=t&TranscodeReasons=${encodeURIComponent(reasons)}`,
    playMethod: 'Transcode',
    mediaSource: media,
  }) as StreamPlan

const film = (id: string, media: MediaSourceInfo, ids: Record<string, string> = { Tmdb: '1' }) =>
  ({ Id: id, Name: 'Big Film', Type: 'Movie', ProviderIds: ids, MediaSources: [media] }) as BaseItemDto

describe('convertsLargePicture', () => {
  it('spots a 4K picture being re-encoded', () => {
    expect(convertsLargePicture(plan('ContainerNotSupported,VideoCodecNotSupported'))).toBe(true)
    expect(convertsLargePicture(plan('AudioCodecNotSupported,ContainerBitrateExceedsLimit'))).toBe(true)
  })

  it('leaves a 4K file alone when only its container or sound is converted', () => {
    // The exact reasons Jellyfin 12.4 gave for an HEVC mkv it copied.
    expect(convertsLargePicture(plan('ContainerNotSupported,AudioCodecNotSupported'))).toBe(false)
  })

  it('leaves direct play and 1080p conversions alone', () => {
    expect(convertsLargePicture({ ...plan('VideoCodecNotSupported'), playMethod: 'DirectPlay' })).toBe(false)
    expect(convertsLargePicture(plan('VideoCodecNotSupported', source(1920, 1080)))).toBe(false)
  })

  it('counts burned-in subtitles, which always re-encode the picture', () => {
    expect(convertsLargePicture(plan('SubtitleCodecNotSupported'), true)).toBe(true)
    // Not burned in: that reason is about a track `resolveStream` switches off.
    expect(convertsLargePicture(plan('SubtitleCodecNotSupported'))).toBe(false)
  })
})

describe('mayLowerQuality', () => {
  it('is only for titles above 1080p, which may have a smaller copy', () => {
    expect(mayLowerQuality(film('a', source(3840, 1600)))).toBe(true)
    expect(mayLowerQuality(film('a', source(1920, 1080)))).toBe(false)
    expect(mayLowerQuality(null)).toBe(false)
  })

  it('goes by the version that was asked for', () => {
    const item = { MediaSources: [{ ...source(3840, 1600), Id: 'uhd' }, { ...source(1920, 1080), Id: 'hd' }] }
    expect(mayLowerQuality(item as BaseItemDto, 'hd')).toBe(false)
    expect(mayLowerQuality(item as BaseItemDto, 'uhd')).toBe(true)
  })
})

describe('convertedVariants', () => {
  it('finds the variant Jellyfin adds for players that cannot show HDR', () => {
    const copied = 'http://jf/videos/1/main.m3u8?VideoCodec=h264,hevc&TranscodeReasons=ContainerNotSupported'
    const converted = 'http://jf/videos/1/main.m3u8?VideoCodec=h264&AllowVideoStreamCopy=false'
    expect(convertedVariants([copied, converted])).toEqual([1])
    expect(convertedVariants([converted + '&Tag=1'])).toEqual([0])
    expect(convertedVariants([copied, copied + '&AllowVideoStreamCopy=true'])).toEqual([])
  })
})

describe('isAbove1080p', () => {
  it('goes by either side, so wide films count and 1088-line ones do not', () => {
    expect(isAbove1080p(source(3840, 1600))).toBe(true)
    expect(isAbove1080p(source(2880, 2160))).toBe(true)
    expect(isAbove1080p(source(1920, 1088))).toBe(false)
    expect(isAbove1080p(undefined)).toBe(false)
  })
})

describe('pickSmallerCopy', () => {
  it('prefers H.264, then the sharpest', () => {
    const picked = pickSmallerCopy([
      film('hevc', source(1920, 1080, { Codec: 'hevc' })),
      film('sd', source(720, 480)),
      film('hd', source(1920, 800)),
    ])
    expect(picked?.Id).toBe('hd')
  })

  it('never picks another 4K file, a 3D one, or one with no picture', () => {
    expect(
      pickSmallerCopy([
        film('uhd', source(3840, 2160)),
        film('3d', { ...source(1920, 1080), Video3DFormat: 'HalfSideBySide' }),
        film('empty', { Id: 'x', MediaStreams: [] } as MediaSourceInfo),
      ]),
    ).toBeNull()
  })
})

describe('findSmallerCopy', () => {
  it('matches a film by database id, not by name', async () => {
    const api = {
      items: async () => ({
        Items: [
          film('4k', source(3840, 1600)),
          film('remake', source(1920, 1080), { Tmdb: '2' }),
          film('unmatched', source(1920, 1080), {}),
          film('hd', source(1920, 800)),
        ],
      }),
    } as unknown as JellyfinApi
    expect((await findSmallerCopy(api, film('4k', source(3840, 1600))))?.Id).toBe('hd')
  })

  it('matches an episode by show, season and number', async () => {
    const show = (id: string) => ({ Id: id, Name: 'Show', Type: 'Series', ProviderIds: { Tvdb: '7' } })
    const episode = (id: string, season: number, number: number) => ({
      Id: id,
      Type: 'Episode',
      ParentIndexNumber: season,
      IndexNumber: number,
      MediaSources: [source(1920, 1080)],
    })
    const api = {
      item: async () => show('show-4k'),
      items: async () => ({ Items: [show('show-4k'), show('show-hd')] }),
      episodes: async (id: string) => ({
        Items: id === 'show-hd' ? [episode('s1e2', 1, 2), episode('s2e2', 2, 2)] : [],
      }),
    } as unknown as JellyfinApi
    const wanted = { ...episode('4k', 2, 2), SeriesId: 'show-4k' } as BaseItemDto
    expect((await findSmallerCopy(api, wanted))?.Id).toBe('s2e2')
  })
})

describe('latestPosition', () => {
  const at = (ticks: number, date?: string) =>
    ({ UserData: { PlaybackPositionTicks: ticks, LastPlayedDate: date } }) as BaseItemDto

  it('resumes from whichever copy was watched last', () => {
    expect(latestPosition(at(10, '2026-12-01T00:00:00Z'), at(50, '2026-12-02T00:00:00Z'))).toBe(50)
    expect(latestPosition(at(10, '2026-12-03T00:00:00Z'), at(50, '2026-12-02T00:00:00Z'))).toBe(10)
    expect(latestPosition(at(10), at(0))).toBe(10)
  })
})

describe('matchingTrack', () => {
  const tracks = (...streams: object[]) => ({ MediaStreams: streams }) as MediaSourceInfo
  const from = tracks(
    { Type: 'Audio', Index: 1, Language: 'eng', IsDefault: true },
    { Type: 'Audio', Index: 2, Language: 'jpn' },
    { Type: 'Subtitle', Index: 5, Language: 'eng' },
  )
  const to = tracks(
    { Type: 'Audio', Index: 1, Language: 'eng', IsDefault: true },
    { Type: 'Audio', Index: 4, Language: 'jpn' },
    { Type: 'Subtitle', Index: 6, Language: 'eng', IsForced: true },
    { Type: 'Subtitle', Index: 7, Language: 'eng' },
  )

  it('carries the language over, whatever its number in the other file', () => {
    expect(matchingTrack('Audio', 2, from, to)).toBe(4)
    expect(matchingTrack('Subtitle', 5, from, to)).toBe(7)
  })

  it('names nothing when the copy already opens in that language, or lacks it', () => {
    expect(matchingTrack('Audio', 1, from, to)).toBeUndefined()
    expect(matchingTrack('Audio', 2, from, tracks())).toBeUndefined()
    expect(matchingTrack('Audio', undefined, from, to)).toBeUndefined()
  })
})

describe('replaceInQueue', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('keeps the queue going from the copy', () => {
    startQueue('list', ['a', 'b', 'c'], 'b')
    replaceInQueue('b', 'b-hd')
    expect(queueFor('b-hd')).toMatchObject({ ids: ['a', 'b-hd', 'c'], index: 1 })
  })

  it('stays where the viewer is when both copies are queued', () => {
    startQueue('list', ['b-hd', 'a', 'b', 'c'], 'b')
    replaceInQueue('b', 'b-hd')
    expect(queueFor('b-hd')).toMatchObject({ ids: ['a', 'b-hd', 'c'], index: 1 })
    expect(nextInQueue('b-hd')).toBe('c')

    startQueue('list', ['a', 'b', 'c', 'b-hd'], 'b')
    replaceInQueue('b', 'b-hd')
    expect(queueFor('b-hd')).toMatchObject({ ids: ['a', 'b-hd', 'c'], index: 1 })
  })
})
