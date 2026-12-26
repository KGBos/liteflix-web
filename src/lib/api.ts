import { personRequestPath } from './persons'
import { devicesRequest, summariseDevices } from './devices'
import { pluginConfigPath, pluginTogglePath } from './plugins'
import { FALLBACK_FONT_LIST_PATH, assStreamPath, fallbackFontPath } from './assSubtitles'
import { blobToBase64, canEditUserImage } from './userImages'
import type { DeviceInfo, DeviceOverview, DeviceScope } from './devices'
import type { MediaSegment } from './segments'
import { PGS_SUBTITLE_PROFILE } from './pgsSubtitles'
import type { ProbeResult } from './bandwidth'
import type {
  ActivityLogEntry,
  AuthenticationInfo,
  BaseItemDto,
  BaseItemDtoQueryResult,
  BrandingOptionsDto,
  CountryInfo,
  CultureDto,
  EncodingOptions,
  FileSystemEntryInfo,
  FontFile,
  ItemCounts,
  LibraryOptions,
  LocalizationOption,
  LogFile,
  NetworkConfiguration,
  PlaybackInfoResponse,
  PackageInfo,
  PluginInfo,
  RemoteImageInfo,
  RemoteSearchResult,
  RepositoryInfo,
  SearchHintResult,
  ServerConfiguration,
  SessionInfoDto,
  SystemInfo,
  TaskInfo,
  UserDto,
  UserPolicy,
  VirtualFolderInfo,
  DisplayPreferencesDto,
} from '@jellyfin/sdk/lib/generated-client/models'

export const CLIENT_NAME = 'Liteflix'
import { reportSessionExpired, sessionGeneration } from './sessionExpiry'
/**
 * Sent on every request and recorded by the server against the session, so a
 * wrong value here is what the admin dashboard and the Devices list show.
 *
 * The fallback is deliberately not a version number. A plausible one is how
 * this went unnoticed for four releases: 1.0.0 looked like an answer, so
 * nobody asked. `0.0.0-unknown` is visibly broken, and a build that lost the
 * define gets chased instead of believed.
 */
export const CLIENT_VERSION =
  typeof __LITEFLIX_VERSION__ === 'string' ? __LITEFLIX_VERSION__ : '0.0.0-unknown'

/** A SyncPlay group as the server lists it. */
export interface GroupInfoDto {
  GroupId?: string
  GroupName?: string
  State?: 'Idle' | 'Waiting' | 'Paused' | 'Playing'
  Participants?: string[]
  LastUpdatedAt?: string
}

/**
 * What this device reports about itself when the group is waiting.
 *
 * `When` is this device's clock expressed on the server's, which is why the
 * offset has to be measured before any of this is meaningful.
 */
export interface SyncPlayReadyState {
  When: string
  PositionTicks: number
  IsPlaying: boolean
  PlaylistItemId: string
}

const SESSION_KEY = 'liteflix.session'
const DEVICE_KEY = 'liteflix.deviceId'

export interface Session {
  server: string
  userId: string
  userName: string
  token: string
}

/**
 * A v4 UUID that works outside a secure context.
 *
 * `crypto.randomUUID` is only defined on HTTPS or localhost. Served over plain
 * HTTP on a LAN address it is undefined — and because this is called from
 * `authHeader()`, that threw before any authenticated request was sent. The
 * symptom was bizarre: unauthenticated calls succeeded, everything else
 * silently never happened, and sign-in was impossible.
 *
 * `getRandomValues` has no such restriction, so it is the real fallback.
 */
function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }

  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40 // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }

  // Last resort. This only labels a device in Jellyfin's session list; it is
  // not a secret and nothing is authorised by it.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

/** Stable per-browser id — Jellyfin ties playback sessions and "device" listings to it. */
export function deviceId(): string {
  let id: string | null = null
  try {
    id = localStorage.getItem(DEVICE_KEY)
  } catch {
    // Private mode with storage blocked — fall through to a fresh id.
  }
  if (!id) {
    id = randomUuid()
    try {
      localStorage.setItem(DEVICE_KEY, id)
    } catch {
      /* not persisting is survivable; the session still works */
    }
  }
  return id
}

export function loadSession(): Session | null {
  const raw = localStorage.getItem(SESSION_KEY)
  if (!raw) return null
  try {
    const s = JSON.parse(raw) as Session
    return s.server && s.token && s.userId ? s : null
  } catch {
    return null
  }
}

export function saveSession(s: Session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(s))
}

export function clearSession() {
  localStorage.removeItem(SESSION_KEY)
}

/**
 * The scheme of the page Liteflix is being served from, where there is one.
 *
 * Not `location.protocol` inline: it is the default argument of the two pure
 * functions below, which are tested in node, where there is no `location` at
 * all. Unexported for the same reason nothing outside this module wants it —
 * the question callers actually have is one of those two.
 */
function pageProtocol(): string {
  return typeof location === 'undefined' ? 'http:' : location.protocol
}

/**
 * A typed address, turned into an origin.
 *
 * The scheme is the part worth explaining. A bare `jellyfin.lan` used to
 * become `http://jellyfin.lan` always — including when Liteflix itself was
 * being served over TLS, where a browser blocks a plain-HTTP request outright
 * as mixed content. The request never leaves, `fetch` rejects with the same
 * bare TypeError it uses for a dead host, and the viewer was told "Could not
 * reach that server. Check the address…" about an address that was correct.
 *
 * So a bare hostname inherits the page's own scheme, which is the one that can
 * actually be fetched. An address typed with a scheme is left exactly as
 * typed — someone who writes `http://` on an HTTPS page has said something
 * specific, and `unreachableMessage` is where that gets explained rather than
 * silently rewritten.
 */
export function normalizeServer(url: string, protocol: string = pageProtocol()): string {
  let u = url.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(u)) {
    u = `${protocol === 'https:' ? 'https:' : 'http:'}//${u}`
  }
  return u
}

/**
 * Whether the browser will refuse this request before making it.
 *
 * An HTTPS page may not fetch an HTTP origin. There is nothing wrong with the
 * address and nothing wrong with the server; the combination is simply not
 * allowed, and saying "check the address" about it sends people to look at the
 * one thing that is not the problem.
 *
 * Test seam: `unreachableMessage` is the only caller, and this is exported so
 * the rule can be checked on its own rather than through the sentence.
 */
export function mixedContentBlocked(server: string, protocol: string = pageProtocol()): boolean {
  return protocol === 'https:' && /^http:\/\//i.test(server.trim())
}

/** Why a sign-in request never got an answer. */
export function unreachableMessage(server: string, protocol: string = pageProtocol()): string {
  if (mixedContentBlocked(server, protocol)) {
    return (
      'Liteflix is being served over HTTPS, so the browser blocks this request to a plain http:// ' +
      'address before it is made. Use an https:// address for the server, or open Liteflix over ' +
      'http:// as well.'
    )
  }
  return 'Could not reach that server. Check the address, and that it is running and reachable from this device.'
}

/**
 * Jellyfin's auth scheme. The token is omitted while logging in — the same
 * header carries client identity for unauthenticated calls too.
 */
export function authHeader(token?: string): string {
  const parts = [
    `Client="${CLIENT_NAME}"`,
    `Device="${browserName()}"`,
    `DeviceId="${deviceId()}"`,
    `Version="${CLIENT_VERSION}"`,
  ]
  if (token) parts.push(`Token="${token}"`)
  return `MediaBrowser ${parts.join(', ')}`
}

function browserName(): string {
  const ua = navigator.userAgent
  if (ua.includes('Firefox/')) return 'Firefox'
  if (ua.includes('Edg/')) return 'Edge'
  if (ua.includes('Chrome/')) return 'Chrome'
  if (ua.includes('Safari/')) return 'Safari'
  return 'Browser'
}

export class ApiError extends Error {
  readonly status: number
  /** Raw response body — Jellyfin puts the real reason here on 4xx/5xx. */
  readonly detail: string
  /**
   * Whether `message` describes the transport rather than the problem.
   *
   * `GET /UserItems/Resume failed (401)` is the right thing to put in a log
   * and the wrong thing to put in front of someone waiting for their
   * Continue Watching row. Marking it lets `errorText` choose the sentence
   * the screen already has instead, without losing the technical one for the
   * places — the player, the dashboard — that genuinely want it.
   */
  readonly technical: boolean

  constructor(message: string, status: number, detail = '', technical = false) {
    super(detail ? `${message}: ${detail}` : message)
    this.status = status
    this.detail = detail
    this.technical = technical
  }
}

/**
 * What to put in front of a person when a request fails.
 *
 * Every call site already carries a sentence written for its own screen —
 * "This row couldn't load.", "Your history couldn't load." They were simply
 * unreachable: the guard was `err instanceof Error ? err.message : fallback`,
 * and an `ApiError` is an `Error`, so the fallback never ran and the raw
 * method-and-path string won every time.
 */
export function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.technical ? fallback : err.message
  if (err instanceof Error && err.message) return err.message
  return fallback
}

// number[] is here for /Items' `years`, which takes a list rather than a range.
type Query = Record<string, string | number | boolean | string[] | number[] | undefined | null>

/*
  Lists that have to be sent as repeated parameters rather than one comma
  separated value.

  Most of Jellyfin's list parameters — `fields`, `includeItemTypes`, `sortBy` —
  bind from a comma separated string, which is why that is the default here.
  A parameter typed as an array of *enums* does not: it binds through
  `Enum.TryParse`, which reads a comma separated string as flags syntax. So
  `Intro,Outro` parses, by accident, into a value that happens to be
  representable and answers 200, while `Intro,Outro,Recap` is not and answers
  400 — which is how a malformed request passed for a working one until every
  segment type was asked for at once.

  Verified against 10.11.8: the five types Liteflix wants are a 400 comma
  separated and a 200 repeated.
*/
const REPEATED_QUERY_KEYS = new Set(['includeSegmentTypes'])

export function buildUrl(server: string, path: string, query: Query = {}): string {
  const url = new URL(path.replace(/^\//, ''), `${server}/`)
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v) && REPEATED_QUERY_KEYS.has(k)) {
      for (const one of v) url.searchParams.append(k, String(one))
      continue
    }
    url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v))
  }
  return url.toString()
}

/**
 * Requested widths are snapped to these. Jellyfin caches resized images by
 * their exact parameters, so asking for 337px then 341px produces two cache
 * misses and two resizes for what looks like the same picture.
 */
const WIDTH_BUCKETS = [
  160, 240, 320, 384, 480, 640, 800, 960, 1280, 1600, 1920, 2560, 2880, 3840,
]

/**
 * Capped at 2. The official client multiplies by the raw device pixel ratio,
 * but a 3x phone then asks for a 5760px hero — bandwidth far out of proportion
 * to what anyone can see on a handset.
 */
const MAX_PIXEL_RATIO = 2

export function scaleForDisplay(width: number): number {
  const ratio = Math.min(
    typeof window === 'undefined' ? 1 : (window.devicePixelRatio ?? 1),
    MAX_PIXEL_RATIO,
  )
  const target = Math.ceil(width * ratio)
  return WIDTH_BUCKETS.find((bucket) => bucket >= target) ?? WIDTH_BUCKETS.at(-1)!
}

export class JellyfinApi {
  private readonly generation = sessionGeneration()
  readonly session: Session

  constructor(session: Session) {
    this.session = session
  }

  get server() {
    return this.session.server
  }

  get userId() {
    return this.session.userId
  }

  url(path: string, query: Query = {}) {
    return buildUrl(this.session.server, path, query)
  }

  /**
   * Appends the token as a query param — for <img>/<video> src, which can't set headers.
   *
   * `ApiKey`, not the older `api_key`: Jellyfin 12 answers that spelling with a 401.
   */
  authedUrl(path: string, query: Query = {}) {
    return this.url(path, { ...query, ApiKey: this.session.token })
  }

  async request<T>(path: string, init: RequestInit & { query?: Query } = {}): Promise<T> {
    const { query, ...rest } = init
    const res = await fetch(this.url(path, query), {
      ...rest,
      headers: {
        Accept: 'application/json',
        Authorization: authHeader(this.session.token),
        ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
        ...rest.headers,
      },
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      if (res.status === 401) reportSessionExpired(this.generation)
      throw new ApiError(
        `${rest.method ?? 'GET'} ${path} failed (${res.status})`,
        res.status,
        detail.slice(0, 400),
        true,
      )
    }
    if (res.status === 204 || res.headers.get('content-length') === '0') {
      return undefined as T
    }
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  }

  // -------------------------------------------------------- remote control

  /**
   * Other devices signed in to this server that accept remote control.
   *
   * `activeWithinSeconds` keeps the list to things plausibly still on — a
   * phone that was used yesterday is not somewhere you want to start playback.
   *
   * `controllableByUserId` is the part that matters on a shared server. Without
   * it `/Sessions` answers with every session the caller may *see*, and the
   * filtering here only ever removed this device — so on a family server the
   * picker listed "Living Room TV — Emma — Euphoria S01E03" and offered to
   * pause it. With it the server applies its own permission check instead:
   * sessions belonging to other accounts are returned only to someone holding
   * EnableRemoteControlOfOtherUsers, which is the question Liteflix should be
   * asking rather than answering for itself.
   */
  async controllableSessions(activeWithinSeconds = 600): Promise<SessionInfoDto[]> {
    const sessions = await this.requestArray<SessionInfoDto>('/Sessions', {
      query: { activeWithinSeconds, controllableByUserId: this.userId },
    })
    return sessions.filter(
      (s) => s.SupportsRemoteControl && s.DeviceId !== deviceId() && s.Id,
    )
  }

  /** Starts playback of an item on another device. */
  async remotePlay(
    sessionId: string,
    itemIds: string[],
    opts: { startPositionTicks?: number; playCommand?: 'PlayNow' | 'PlayNext' | 'PlayLast' } = {},
  ): Promise<void> {
    await this.request(`/Sessions/${sessionId}/Playing`, {
      method: 'POST',
      query: {
        playCommand: opts.playCommand ?? 'PlayNow',
        itemIds,
        ...(opts.startPositionTicks ? { startPositionTicks: opts.startPositionTicks } : {}),
      },
    })
  }

  /** Transport control for a session this client is driving. */
  async remoteCommand(
    sessionId: string,
    command: 'PlayPause' | 'Pause' | 'Unpause' | 'Stop' | 'NextTrack' | 'PreviousTrack' | 'Seek',
    seekPositionTicks?: number,
  ): Promise<void> {
    await this.request(`/Sessions/${sessionId}/Playing/${command}`, {
      method: 'POST',
      query: seekPositionTicks != null ? { seekPositionTicks } : {},
    })
  }

  /** General commands: volume, mute, and the rest of the device's own controls. */
  async remoteGeneralCommand(
    sessionId: string,
    name: string,
    args: Record<string, string | number> = {},
  ): Promise<void> {
    await this.request(`/Sessions/${sessionId}/Command`, {
      method: 'POST',
      body: JSON.stringify({ Name: name, Arguments: args }),
    })
  }

  // ------------------------------------------------------------- playlists

  /** Playlists this user can see, as ordinary items of type Playlist. */
  async playlists(): Promise<BaseItemDto[]> {
    const res = await this.items({
      includeItemTypes: ['Playlist'],
      recursive: true,
      sortBy: 'SortName',
      sortOrder: 'Ascending',
    })
    return res.Items ?? []
  }

  async playlistItems(playlistId: string): Promise<BaseItemDto[]> {
    const res = await this.request<BaseItemDtoQueryResult>(`/Playlists/${playlistId}/Items`, {
      query: {
        userId: this.userId,
        enableUserData: true,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb'],
        fields: ['Overview', 'ParentId'],
      },
    })
    return res?.Items ?? []
  }

  async createPlaylist(name: string, itemIds: string[] = []): Promise<{ Id?: string }> {
    return this.request('/Playlists', {
      method: 'POST',
      body: JSON.stringify({ Name: name, Ids: itemIds, UserId: this.userId }),
    })
  }

  async addToPlaylist(playlistId: string, itemIds: string[]): Promise<void> {
    await this.request(`/Playlists/${playlistId}/Items`, {
      method: 'POST',
      query: { ids: itemIds, userId: this.userId },
    })
  }

  /** Removes by playlist entry id, which is not the item id. */
  async removeFromPlaylist(playlistId: string, entryIds: string[]): Promise<void> {
    await this.request(`/Playlists/${playlistId}/Items`, {
      method: 'DELETE',
      query: { entryIds },
    })
  }

  async movePlaylistItem(playlistId: string, entryId: string, newIndex: number): Promise<void> {
    await this.request(`/Playlists/${playlistId}/Items/${entryId}/Move/${newIndex}`, {
      method: 'POST',
    })
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    await this.request(`/Items/${playlistId}`, { method: 'DELETE' })
  }

  // ----------------------------------------------------------- collections

  /*
    Unlike /Playlists directly above, which takes a JSON body, all three
    collection routes take everything in the query string. Sending a body
    instead is not an error the server reports — it answers 200 and hands back
    a brand new collection with nothing in it.
  */

  /** Makes a box set, optionally with its first members already inside. */
  async createCollection(name: string, itemIds: string[] = []): Promise<{ Id?: string }> {
    return this.request('/Collections', {
      method: 'POST',
      // Absent rather than empty: `ids=` is read as a list containing one
      // blank id, which is a 400 rather than a collection with no members.
      query: { name, ids: itemIds.length ? itemIds : undefined },
    })
  }

  async addToCollection(collectionId: string, itemIds: string[]): Promise<void> {
    // `ids` is required, so an empty list is a round trip that can only fail.
    if (itemIds.length === 0) return
    await this.request(`/Collections/${collectionId}/Items`, {
      method: 'POST',
      query: { ids: itemIds },
    })
  }

  /** Removes by item id — a collection has no per-entry id the way a playlist does. */
  async removeFromCollection(collectionId: string, itemIds: string[]): Promise<void> {
    if (itemIds.length === 0) return
    await this.request(`/Collections/${collectionId}/Items`, {
      method: 'DELETE',
      query: { ids: itemIds },
    })
  }

  // -------------------------------------------------------------- syncplay

  /** Server-side timestamps for the four-timestamp clock exchange. */
  async utcTime(): Promise<{ RequestReceptionTime: string; ResponseTransmissionTime: string }> {
    return this.request('/GetUtcTime')
  }

  async syncPlayGroups(): Promise<GroupInfoDto[]> {
    return (await this.request<GroupInfoDto[]>('/SyncPlay/List')) ?? []
  }

  async syncPlayNew(groupName: string): Promise<void> {
    await this.request('/SyncPlay/New', {
      method: 'POST',
      body: JSON.stringify({ GroupName: groupName }),
    })
  }

  async syncPlayJoin(groupId: string): Promise<void> {
    await this.request('/SyncPlay/Join', {
      method: 'POST',
      body: JSON.stringify({ GroupId: groupId }),
    })
  }

  async syncPlayLeave(): Promise<void> {
    await this.request('/SyncPlay/Leave', { method: 'POST' })
  }

  /*
    The group acts on these rather than the local player: pressing pause asks
    the server to pause everyone, and the resulting command comes back over the
    socket. Acting locally first would put this device out of step.
  */
  async syncPlayPlay(): Promise<void> {
    await this.request('/SyncPlay/Unpause', { method: 'POST' })
  }

  async syncPlayPause(): Promise<void> {
    await this.request('/SyncPlay/Pause', { method: 'POST' })
  }

  async syncPlaySeek(positionTicks: number): Promise<void> {
    await this.request('/SyncPlay/Seek', {
      method: 'POST',
      body: JSON.stringify({ PositionTicks: Math.max(0, Math.round(positionTicks)) }),
    })
  }

  /** Tells the group this device has buffered and is ready to resume. */
  async syncPlayReady(state: SyncPlayReadyState): Promise<void> {
    await this.request('/SyncPlay/Ready', { method: 'POST', body: JSON.stringify(state) })
  }

  /** Tells the group this device stalled, so everyone waits for it. */
  async syncPlayBuffering(state: SyncPlayReadyState): Promise<void> {
    await this.request('/SyncPlay/Buffering', { method: 'POST', body: JSON.stringify(state) })
  }

  /** Reports measured latency so the server can compensate per device. */
  async syncPlayPing(pingMs: number): Promise<void> {
    await this.request('/SyncPlay/Ping', {
      method: 'POST',
      body: JSON.stringify({ Ping: Math.round(pingMs) }),
    })
  }

  /**
   * A request whose response is expected to be a JSON array.
   *
   * Guarantees one. Jellyfin returns a bare array from some endpoints and a
   * QueryResult from others, a 204 from a few, and an error body if something
   * upstream goes wrong — and every caller here immediately does .map or
   * .find, which throws on anything else and takes the screen down with it.
   */
  private async requestArray<T>(
    path: string,
    init: RequestInit & { query?: Query } = {},
  ): Promise<T[]> {
    const res = await this.request<T[] | { Items?: T[] }>(path, init)
    if (Array.isArray(res)) return res
    const items = (res as { Items?: T[] } | undefined)?.Items
    return Array.isArray(items) ? items : []
  }

  // ---------------------------------------------------------------- images

  imageUrl(
    item: Pick<BaseItemDto, 'Id' | 'ImageTags' | 'BackdropImageTags'>,
    type: 'Primary' | 'Backdrop' | 'Thumb' | 'Logo',
    opts: { width?: number; height?: number; quality?: number } = {},
  ): string | null {
    if (!item.Id) return null
    const tag =
      type === 'Backdrop'
        ? item.BackdropImageTags?.[0]
        : (item.ImageTags as Record<string, string> | undefined)?.[type]
    if (!tag) return null
    return this.imageUrlFor(item.Id, type, tag, opts)
  }

  /** Shared by own-image and inherited-image lookups. */
  private imageUrlFor(
    itemId: string,
    type: string,
    tag: string,
    opts: { width?: number; height?: number; quality?: number } = {},
  ): string {
    return this.url(`/Items/${itemId}/Images/${type}`, {
      tag,
      // 96 matches the official client; 90 was visibly softer on flat artwork.
      quality: opts.quality ?? 96,
      fillWidth: opts.width ? scaleForDisplay(opts.width) : undefined,
      fillHeight: opts.height ? scaleForDisplay(opts.height) : undefined,
    })
  }

  /**
   * Falls back through parent ids so episodes can borrow series art.
   *
   * `height` is optional and only worth passing where the consumer needs a
   * known shape rather than a poster — OS media artwork, which is square.
   */
  posterUrl(item: BaseItemDto, width = 400, height?: number): string | null {
    const own = this.imageUrl(item, 'Primary', { width, height })
    if (own) return own
    const parentId = item.SeriesId ?? item.AlbumId ?? item.ParentId
    const parentTag = item.SeriesPrimaryImageTag ?? item.AlbumPrimaryImageTag
    if (parentId && parentTag) {
      return this.inherited(parentId, 'Primary', parentTag, width, height)
    }
    return null
  }

  private inherited(itemId: string, type: string, tag: string, width: number, height?: number) {
    return this.imageUrlFor(itemId, type, tag, { width, height })
  }

  /**
   * Cover art for the *title* an item belongs to, never a frame of it.
   *
   * `posterUrl` prefers an item's own Primary image, and an episode's Primary
   * is its screenshot — so asking it for an episode gets you a picture of a
   * scene, not the show. Anywhere the job is to identify what you are watching
   * rather than where you are in it, this is the one to use.
   */
  coverUrl(item: BaseItemDto, width = 400, height?: number): string | null {
    if (item.Type === 'Episode' && item.SeriesId && item.SeriesPrimaryImageTag) {
      return this.inherited(item.SeriesId, 'Primary', item.SeriesPrimaryImageTag, width, height)
    }
    return this.posterUrl(item, width, height)
  }

  /**
   * Landscape artwork, in the order the official client uses.
   *
   * Thumb comes before Backdrop, and a series' Thumb is inherited — those two
   * details are why shows looked different here: Backdrop is wide *scenery*
   * art, while Thumb is the curated 16:9 image libraries actually set for a
   * show. Checking Backdrop first showed generic art where Jellyfin shows the
   * intended one.
   */
  backdropUrl(item: BaseItemDto, width = 1920): string | null {
    const ownThumb = this.imageUrl(item, 'Thumb', { width })
    if (ownThumb) return ownThumb

    if (item.SeriesId && item.SeriesThumbImageTag) {
      return this.inherited(item.SeriesId, 'Thumb', item.SeriesThumbImageTag, width)
    }
    if (item.ParentThumbItemId && item.ParentThumbImageTag) {
      return this.inherited(item.ParentThumbItemId, 'Thumb', item.ParentThumbImageTag, width)
    }

    const ownBackdrop = this.imageUrl(item, 'Backdrop', { width })
    if (ownBackdrop) return ownBackdrop

    if (item.ParentBackdropItemId && item.ParentBackdropImageTags?.[0]) {
      return this.inherited(
        item.ParentBackdropItemId,
        'Backdrop',
        item.ParentBackdropImageTags[0],
        width,
      )
    }

    // An episode's own Primary is its 16:9 screenshot — a better landscape
    // fallback than nothing, and specific to that episode.
    if (item.Type === 'Episode') return this.imageUrl(item, 'Primary', { width })
    return null
  }

  /**
   * Scenery for the full-bleed hero. Deliberately Backdrop-only: Thumb art is
   * often a title card, which looks wrong stretched across the page.
   */
  heroBackdropUrl(item: BaseItemDto, width = 1920): string | null {
    const own = this.imageUrl(item, 'Backdrop', { width })
    if (own) return own
    if (item.ParentBackdropItemId && item.ParentBackdropImageTags?.[0]) {
      return this.inherited(
        item.ParentBackdropItemId,
        'Backdrop',
        item.ParentBackdropImageTags[0],
        width,
      )
    }
    return this.backdropUrl(item, width)
  }

  /**
   * The still for one item in a list — an episode row, most importantly.
   *
   * Own image first, deliberately the opposite of `backdropUrl`. A row of cards
   * inherits series art so you can recognise the show; a list of episodes
   * inside one season must show each episode's own screenshot, or every row
   * renders the same picture. The official client's list view has the same
   * split: it reads `ImageTags.Primary` before anything inherited.
   */
  stillUrl(item: BaseItemDto, width = 400): string | null {
    for (const type of ['Primary', 'Thumb', 'Backdrop'] as const) {
      const own = this.imageUrl(item, type, { width })
      if (own) return own
    }

    if (item.SeriesId && item.SeriesThumbImageTag) {
      return this.inherited(item.SeriesId, 'Thumb', item.SeriesThumbImageTag, width)
    }
    if (item.ParentThumbItemId && item.ParentThumbImageTag) {
      return this.inherited(item.ParentThumbItemId, 'Thumb', item.ParentThumbImageTag, width)
    }
    if (item.ParentBackdropItemId && item.ParentBackdropImageTags?.[0]) {
      return this.inherited(
        item.ParentBackdropItemId,
        'Backdrop',
        item.ParentBackdropImageTags[0],
        width,
      )
    }
    if (item.SeriesId && item.SeriesPrimaryImageTag) {
      return this.inherited(item.SeriesId, 'Primary', item.SeriesPrimaryImageTag, width)
    }
    return null
  }

  logoUrl(item: BaseItemDto, width = 640): string | null {
    const own = this.imageUrl(item, 'Logo', { width })
    if (own) return own
    if (item.ParentLogoItemId && item.ParentLogoImageTag) {
      return this.inherited(item.ParentLogoItemId, 'Logo', item.ParentLogoImageTag, width)
    }
    return null
  }

  // ------------------------------------------------------------- item reads

  views() {
    return this.request<BaseItemDtoQueryResult>('/UserViews', {
      query: { userId: this.userId },
    })
  }

  item(itemId: string) {
    return this.request<BaseItemDto>(`/Items/${itemId}`, {
      // Trailer fields are not returned unless asked for by name.
      query: {
        userId: this.userId,
        fields: ['RemoteTrailers', 'LocalTrailerCount', 'Chapters'],
      },
    })
  }

  /**
   * Intro, recap and credits ranges, when something has scanned for them.
   * An empty list simply means no skip buttons, never an error.
   */
  async mediaSegments(itemId: string): Promise<MediaSegment[]> {
    const res = await this.request<{ Items?: MediaSegment[] } | MediaSegment[]>(
      `/MediaSegments/${itemId}`,
      { query: { includeSegmentTypes: ['Intro', 'Outro', 'Recap', 'Preview', 'Commercial'] } },
    )
    // Jellyfin returns a QueryResult here, but a bare array elsewhere; accept both.
    return Array.isArray(res) ? res : (res?.Items ?? [])
  }

  /**
   * The subtitle file exactly as it sits in the container, for libass.
   *
   * Not `request`, because this is not JSON, and not `authedUrl`, because
   * nothing here is loaded by an element that cannot set a header — so the
   * token stays out of the URL. A refusal throws, which is what lets the
   * caller fall back to the `<track>` element rather than showing an error
   * page where the dialogue should be.
   */
  async assSubtitle(itemId: string, mediaSourceId: string, index: number): Promise<string> {
    const path = assStreamPath(itemId, mediaSourceId, index)
    const res = await fetch(this.url(path), {
      headers: { Authorization: authHeader(this.session.token) },
    })
    if (!res.ok) {
      if (res.status === 401) reportSessionExpired(this.generation)
      throw new ApiError(`Could not read the subtitle file (${res.status})`, res.status)
    }
    return res.text()
  }

  /**
   * Fonts the server keeps for subtitles that name one it does not embed.
   *
   * The folder is opt-in and most servers never set it, so an empty list is
   * the ordinary answer — as is a refusal from a server that has the feature
   * turned off entirely. Neither is worth failing subtitle rendering over,
   * which is why this swallows rather than throws.
   */
  async fallbackFonts(): Promise<FontFile[]> {
    try {
      return await this.requestArray<FontFile>(FALLBACK_FONT_LIST_PATH)
    } catch {
      return []
    }
  }

  /**
   * A fallback font's URL, token and all.
   *
   * libass fetches its fonts from inside the WASM worker, which is handed a
   * string and has no way to attach a header to it.
   */
  fallbackFontUrl(name: string) {
    return this.authedUrl(fallbackFontPath(name))
  }

  /** Trailer files held on the server, playable like any other item. */
  async localTrailers(itemId: string): Promise<BaseItemDto[]> {
    return (
      (await this.request<BaseItemDto[]>(`/Items/${itemId}/LocalTrailers`, {
        query: { userId: this.userId },
      })) ?? []
    )
  }

  items(query: Query) {
    return this.request<BaseItemDtoQueryResult>('/Items', {
      query: {
        userId: this.userId,
        enableUserData: true,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb', 'Logo'],
        imageTypeLimit: 1,
        ...query,
      },
    })
  }

  resume(query: Query = {}) {
    return this.request<BaseItemDtoQueryResult>('/UserItems/Resume', {
      query: {
        userId: this.userId,
        limit: 20,
        mediaTypes: ['Video'],
        enableUserData: true,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb', 'Logo'],
        imageTypeLimit: 1,
        fields: ['Overview', 'PrimaryImageAspectRatio', 'ParentId', 'Genres', 'Studios', 'Tags'],
        ...query,
      },
    })
  }

  /**
   * Episodes of series in this library that have not aired yet.
   *
   * The server answers with whatever its metadata knows about, which is a
   * mixture: episodes already downloaded that happen to air today, and
   * episodes it only knows the date of. `LocationType` tells the two apart,
   * and `PremiereDate` is what the schedule is built from — see
   * `lib/schedule.ts` for why that date needs care.
   */
  upcoming(query: Query = {}) {
    return this.request<BaseItemDtoQueryResult>('/Shows/Upcoming', {
      query: {
        userId: this.userId,
        limit: 200,
        enableUserData: true,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb'],
        imageTypeLimit: 1,
        fields: ['Overview', 'ParentId', 'PremiereDate', 'AirTime'],
        ...query,
      },
    })
  }

  nextUp(query: Query = {}) {
    return this.request<BaseItemDtoQueryResult>('/Shows/NextUp', {
      query: {
        userId: this.userId,
        limit: 20,
        enableUserData: true,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb', 'Logo'],
        imageTypeLimit: 1,
        fields: ['Overview', 'ParentId', 'Genres', 'Studios', 'Tags'],
        ...query,
      },
    })
  }

  /** /Items/Latest returns a bare array, not a query result. */
  latest(query: Query = {}) {
    return this.requestArray<BaseItemDto>('/Items/Latest', {
      query: {
        userId: this.userId,
        limit: 20,
        groupItems: true,
        enableUserData: true,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb', 'Logo'],
        imageTypeLimit: 1,
        fields: ['Overview', 'ParentId', 'Genres', 'Studios', 'Tags'],
        ...query,
      },
    })
  }

  similar(itemId: string, limit = 16) {
    return this.request<BaseItemDtoQueryResult>(`/Items/${itemId}/Similar`, {
      query: {
        userId: this.userId,
        limit,
        enableUserData: true,
        fields: ['Overview'],
      },
    })
  }

  /**
   * One person's own record — biography, dates, birthplace, portrait.
   *
   * Keyed by name, which is Jellyfin's design rather than a choice here; the
   * encoding of that name lives in `personRequestPath` so it can be tested
   * against the apostrophes and accents real names carry.
   */
  person(name: string) {
    const path = personRequestPath(name)
    if (!path) {
      // Without this, a blank name asks for `/Persons` — the entire person
      // index — and the page would render whoever happened to be first.
      return Promise.reject(new ApiError('A person lookup needs a name', 400))
    }
    return this.request<BaseItemDto>(path, { query: { userId: this.userId } })
  }

  seasons(seriesId: string) {
    return this.request<BaseItemDtoQueryResult>(`/Shows/${seriesId}/Seasons`, {
      query: { userId: this.userId, enableUserData: true },
    })
  }

  episodes(seriesId: string, seasonId?: string) {
    return this.request<BaseItemDtoQueryResult>(`/Shows/${seriesId}/Episodes`, {
      query: {
        userId: this.userId,
        seasonId,
        enableUserData: true,
        fields: ['Overview', 'MediaSources'],
      },
    })
  }

  searchHints(term: string, limit = 40) {
    return this.request<SearchHintResult>('/Search/Hints', {
      query: {
        userId: this.userId,
        searchTerm: term,
        limit,
        includeItemTypes: ['Movie', 'Series', 'Episode', 'BoxSet'],
      },
    })
  }

  // ------------------------------------------------------------ user state

  setFavorite(itemId: string, favorite: boolean) {
    return this.request<unknown>(`/UserFavoriteItems/${itemId}`, {
      method: favorite ? 'POST' : 'DELETE',
      query: { userId: this.userId },
    })
  }

  /**
   * Marks one item watched or unwatched.
   *
   * One item is all it is. Pointed at a season it returns 200 having reported
   * nothing about the episodes underneath — how many there were, how many
   * changed, whether any of it failed — so "mark this season watched" cannot be
   * built on it. `bulkPlayed.ts` fans this out over the real episode ids
   * instead, and knows what it wrote.
   *
   * Marking played also resets the playback position server-side (MarkPlayed
   * takes the item off the resume list as a side effect), which is why nothing
   * calls `clearResumePosition` alongside it.
   */
  setPlayed(itemId: string, played: boolean) {
    return this.request<unknown>(`/UserPlayedItems/${itemId}`, {
      method: played ? 'POST' : 'DELETE',
      query: { userId: this.userId },
    })
  }

  /**
   * Forgets where the viewer got to, which is what takes something off
   * Continue Watching.
   *
   * Deliberately not `DELETE /UserPlayedItems/{id}`, the other route out of
   * the resume list: that runs MarkUnplayed on the server, which zeroes
   * PlayCount and Played along with the position — abandoning a rewatch would
   * erase that the film had ever been seen. 10.11's user-data endpoint merges
   * only the fields present in the body, so sending the position alone leaves
   * played state, play count and favourite exactly as they were.
   */
  clearResumePosition(itemId: string) {
    return this.request<unknown>(`/UserItems/${itemId}/UserData`, {
      method: 'POST',
      query: { userId: this.userId },
      body: JSON.stringify({ PlaybackPositionTicks: 0 }),
    })
  }

  // ------------------------------------------------------------ system/admin

  currentUser() {
    return this.request<UserDto>('/Users/Me')
  }

  systemInfo() {
    return this.request<SystemInfo>('/System/Info')
  }

  itemCounts() {
    return this.request<ItemCounts>('/Items/Counts')
  }

  allUsers() {
    return this.requestArray<UserDto>('/Users')
  }

  /** Sessions seen recently — the server keeps stale ones around otherwise. */
  sessions(activeWithinSeconds = 960) {
    return this.requestArray<SessionInfoDto>('/Sessions', { query: { activeWithinSeconds } })
  }

  scheduledTasks() {
    return this.requestArray<TaskInfo>('/ScheduledTasks', { query: { isHidden: false } })
  }

  runTask(taskId: string) {
    return this.request<void>(`/ScheduledTasks/Running/${taskId}`, { method: 'POST' })
  }

  stopTask(taskId: string) {
    return this.request<void>(`/ScheduledTasks/Running/${taskId}`, { method: 'DELETE' })
  }

  activityLog(limit = 20) {
    return this.request<{ Items?: ActivityLogEntry[]; TotalRecordCount?: number }>(
      '/System/ActivityLog/Entries',
      { query: { limit, startIndex: 0 } },
    )
  }

  refreshLibraries() {
    return this.request<void>('/Library/Refresh', { method: 'POST' })
  }

  // -------------------------------------------------------- user management
  // 10.11 moved most of these: updates POST to /Users?userId=, not
  // /Users/{userId}, and passwords live at /Users/Password.

  createUser(name: string, password?: string) {
    return this.request<UserDto>('/Users/New', {
      method: 'POST',
      body: JSON.stringify({ Name: name, Password: password || undefined }),
    })
  }

  deleteUser(userId: string) {
    return this.request<void>(`/Users/${userId}`, { method: 'DELETE' })
  }

  updateUser(userId: string, user: UserDto) {
    return this.request<void>('/Users', {
      method: 'POST',
      query: { userId },
      body: JSON.stringify(user),
    })
  }

  updateUserPolicy(userId: string, policy: UserPolicy) {
    return this.request<void>(`/Users/${userId}/Policy`, {
      method: 'POST',
      body: JSON.stringify(policy),
    })
  }

  /**
   * Changes the signed-in account's own password. Jellyfin answers 403 when the
   * current one is wrong, and signs the account out everywhere but here.
   */
  changeOwnPassword(currentPassword: string, newPassword: string) {
    return this.request<void>('/Users/Password', {
      method: 'POST',
      query: { userId: this.userId },
      body: JSON.stringify({ CurrentPw: currentPassword, NewPw: newPassword, ResetPassword: false }),
    })
  }

  /** Admins may set another user's password without knowing the current one. */
  setUserPassword(userId: string, newPassword: string) {
    return this.request<void>('/Users/Password', {
      method: 'POST',
      query: { userId },
      body: JSON.stringify({ NewPw: newPassword, ResetPassword: false }),
    })
  }

  /** Clears the password entirely — the account then signs in with none. */
  resetUserPassword(userId: string) {
    return this.request<void>('/Users/Password', {
      method: 'POST',
      query: { userId },
      body: JSON.stringify({ ResetPassword: true }),
    })
  }

  // --------------------------------------------------------- profile picture

  /**
   * Replaces a user's profile picture with the bytes given.
   *
   * `/UserImage` wants the image itself under an `image/*` content type — not
   * multipart, not a JSON envelope with base64 in it. The header has to be set
   * explicitly because `request` labels anything carrying a body as
   * `application/json`, and this is the one call here where that is wrong.
   *
   * What arrives is whatever leaves: the route does no resizing, so callers
   * come through `prepareAvatarUpload` rather than handing over a camera file.
   */
  async uploadUserImage(opts: {
    isAdmin: boolean
    userId: string
    blob: Blob
    contentType: string
  }) {
    this.assertMayEditImage(opts)
    /*
      Base64, not the bytes — and the server's own OpenAPI says otherwise.

      `/UserImage` advertises `image/*` with `format: binary`, and posting the
      blob that describes fails with a FormatException out of
      ThrowBase64FormatException: the controller reads the body as a base64
      string whatever the document claims. Sending the raw bytes gets a 500 and
      leaves a zero-byte image record behind, which then breaks every later
      upload as well.
    */
    return this.request<void>('/UserImage', {
      method: 'POST',
      query: { userId: opts.userId },
      body: await blobToBase64(opts.blob),
      headers: { 'Content-Type': opts.contentType },
    })
  }

  /** Takes the picture away, which drops the account back to its initial. */
  async deleteUserImage(opts: { isAdmin: boolean; userId: string }) {
    this.assertMayEditImage(opts)
    return this.request<void>('/UserImage', {
      method: 'DELETE',
      query: { userId: opts.userId },
    })
  }

  /*
    Refused before anything is sent, rather than left to the server's 403. A
    request that should never have been offered is a bug in whatever offered
    it, and the failing response is a poor place to find that out.
  */
  private assertMayEditImage(opts: { isAdmin: boolean; userId: string }) {
    const allowed = canEditUserImage({
      isAdmin: opts.isAdmin,
      targetUserId: opts.userId,
      currentUserId: this.userId,
    })
    if (!allowed) {
      throw new Error('Only an administrator can change another account’s picture.')
    }
  }

  // ---------------------------------------------------------------- devices

  /**
   * Every device the server has issued a token to, already sorted, grouped and
   * with the browser in hand flagged.
   *
   * The flagging happens here rather than in a component because it depends on
   * `deviceId()`, and a screen that forgot to pass it would draw a revoke
   * button that signs the viewer out with no warning. The permission gate is
   * here for the same reason: a non-admin never gets as far as a request.
   */
  async devices(opts: { isAdmin: boolean; scope: DeviceScope }): Promise<DeviceOverview> {
    const query = devicesRequest({ ...opts, userId: this.userId })
    const list = query
      ? await this.requestArray<DeviceInfo>('/Devices', { query })
      : []
    return summariseDevices({ devices: list, currentDeviceId: deviceId() })
  }

  /** Signs a device out for good — the id goes in the query, not the path. */
  revokeDevice(id: string) {
    return this.request<void>('/Devices', { method: 'DELETE', query: { id } })
  }

  // ------------------------------------------------------------------- logs

  logFiles() {
    return this.requestArray<LogFile>('/System/Logs')
  }

  /** Log contents are plain text, not JSON. */
  async logFile(name: string): Promise<string> {
    const res = await fetch(this.url('/System/Logs/Log', { name }), {
      headers: { Authorization: authHeader(this.session.token) },
    })
    if (!res.ok) {
      if (res.status === 401) reportSessionExpired(this.generation)
      throw new ApiError(`Could not read ${name} (${res.status})`, res.status)
    }
    return res.text()
  }

  // --------------------------------------------------------- configuration
  // Named config sections live under /System/Configuration/{key}; the root
  // document is the ServerConfiguration itself.

  networkConfig() {
    return this.request<NetworkConfiguration>('/System/Configuration/network')
  }

  saveNetworkConfig(config: NetworkConfiguration) {
    return this.request<void>('/System/Configuration/network', {
      method: 'POST',
      body: JSON.stringify(config),
    })
  }

  serverConfig() {
    return this.request<ServerConfiguration>('/System/Configuration')
  }

  saveServerConfig(config: ServerConfiguration) {
    return this.request<void>('/System/Configuration', {
      method: 'POST',
      body: JSON.stringify(config),
    })
  }

  encodingConfig() {
    return this.request<EncodingOptions>('/System/Configuration/encoding')
  }

  saveEncodingConfig(config: EncodingOptions) {
    return this.request<void>('/System/Configuration/encoding', {
      method: 'POST',
      body: JSON.stringify(config),
    })
  }

  branding() {
    return this.request<BrandingOptionsDto>('/Branding/Configuration')
  }

  saveBranding(options: BrandingOptionsDto) {
    return this.request<void>('/System/Configuration/Branding', {
      method: 'POST',
      body: JSON.stringify(options),
    })
  }

  // ------------------------------------------------------------- libraries

  virtualFolders() {
    return this.requestArray<VirtualFolderInfo>('/Library/VirtualFolders')
  }

  addLibrary(opts: {
    name: string
    collectionType?: string
    paths: string[]
    libraryOptions?: LibraryOptions
  }) {
    return this.request<void>('/Library/VirtualFolders', {
      method: 'POST',
      query: {
        name: opts.name,
        collectionType: opts.collectionType,
        paths: opts.paths,
        refreshLibrary: true,
      },
      body: JSON.stringify({ LibraryOptions: opts.libraryOptions ?? {} }),
    })
  }

  removeLibrary(name: string) {
    return this.request<void>('/Library/VirtualFolders', {
      method: 'DELETE',
      query: { name, refreshLibrary: true },
    })
  }

  renameLibrary(name: string, newName: string) {
    return this.request<void>('/Library/VirtualFolders/Name', {
      method: 'POST',
      query: { name, newName },
    })
  }

  saveLibraryOptions(id: string, libraryOptions: LibraryOptions) {
    return this.request<void>('/Library/VirtualFolders/LibraryOptions', {
      method: 'POST',
      body: JSON.stringify({ Id: id, LibraryOptions: libraryOptions }),
    })
  }

  addLibraryPath(name: string, path: string) {
    return this.request<void>('/Library/VirtualFolders/Paths', {
      method: 'POST',
      body: JSON.stringify({ Name: name, PathInfo: { Path: path } }),
    })
  }

  removeLibraryPath(name: string, path: string) {
    return this.request<void>('/Library/VirtualFolders/Paths', {
      method: 'DELETE',
      query: { name, path, refreshLibrary: true },
    })
  }

  /** Server-side file browser, for picking library folders. */
  directoryContents(path: string) {
    return this.requestArray<FileSystemEntryInfo>('/Environment/DirectoryContents', {
      query: { path, includeDirectories: true, includeFiles: false },
    })
  }

  drives() {
    return this.requestArray<FileSystemEntryInfo>('/Environment/Drives')
  }

  // ------------------------------------------------- plugins, keys, culture

  plugins() {
    return this.requestArray<PluginInfo>('/Plugins')
  }

  uninstallPlugin(pluginId: string) {
    return this.request<void>(`/Plugins/${pluginId}`, { method: 'DELETE' })
  }

  /**
   * A plugin's settings document, or null when there is none to have.
   *
   * Null covers two cases that both end in the same sentence on the screen:
   * the caller is not an administrator, so nothing is sent at all; or the
   * server answered 404, which is what it says for every plugin it has not
   * loaded. That 404 is the ordinary case on a server with an out-of-date
   * plugin — `pluginConfigPlan` normally keeps the request from being made —
   * and letting it throw would put a red error box where the honest answer is
   * "this plugin has no settings".
   */
  async pluginConfiguration(opts: { isAdmin: boolean; pluginId: string }): Promise<unknown> {
    const path = pluginConfigPath(opts)
    if (!path) return null
    try {
      return (await this.request<unknown>(path)) ?? null
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  }

  /**
   * Writes a settings document back.
   *
   * The body is the *whole* document — see `applyPluginConfigEdits`, which is
   * the only thing that should ever build one. This endpoint replaces what is
   * stored rather than merging into it.
   */
  async savePluginConfiguration(opts: { isAdmin: boolean; pluginId: string; config: unknown }) {
    const path = pluginConfigPath(opts)
    // Refused here rather than sent and left to the server, so a write that
    // should never have been offered cannot be the thing that discovers it.
    if (!path) throw new Error('Only an administrator can change plugin settings.')
    return this.request<void>(path, { method: 'POST', body: JSON.stringify(opts.config) })
  }

  async setPluginEnabled(opts: {
    isAdmin: boolean
    pluginId: string
    version: string
    enable: boolean
  }) {
    const path = pluginTogglePath(opts)
    if (!path) throw new Error('Only an administrator can enable or disable a plugin.')
    return this.request<void>(path, { method: 'POST' })
  }

  /** The catalogue, aggregated from every enabled repository. */
  packages() {
    return this.requestArray<PackageInfo>('/Packages')
  }

  installPackage(
    name: string,
    opts: { version?: string; repositoryUrl?: string; assemblyGuid?: string } = {},
  ) {
    return this.request<void>(`/Packages/Installed/${encodeURIComponent(name)}`, {
      method: 'POST',
      query: {
        version: opts.version,
        repositoryUrl: opts.repositoryUrl,
        assemblyGuid: opts.assemblyGuid,
      },
    })
  }

  cancelInstall(packageId: string) {
    return this.request<void>(`/Packages/Installing/${packageId}`, { method: 'DELETE' })
  }

  repositories() {
    return this.requestArray<RepositoryInfo>('/Repositories')
  }

  saveRepositories(repositories: RepositoryInfo[]) {
    return this.request<void>('/Repositories', {
      method: 'POST',
      body: JSON.stringify(repositories),
    })
  }

  apiKeys() {
    return this.request<{ Items?: AuthenticationInfo[] }>('/Auth/Keys')
  }

  createApiKey(app: string) {
    return this.request<void>('/Auth/Keys', { method: 'POST', query: { app } })
  }

  revokeApiKey(key: string) {
    return this.request<void>(`/Auth/Keys/${key}`, { method: 'DELETE' })
  }

  cultures() {
    return this.requestArray<CultureDto>('/Localization/Cultures')
  }

  countries() {
    return this.requestArray<CountryInfo>('/Localization/Countries')
  }

  localizationOptions() {
    return this.requestArray<LocalizationOption>('/Localization/Options')
  }

  quickConnectEnabled() {
    return this.request<boolean>('/QuickConnect/Enabled')
  }

  /*
    ── Settings that follow the account ──────────────────────────────────────

    Jellyfin keeps a per-user, per-client bag of preferences here. `client` is
    ours to name and scopes the bag, so nothing written by jellyfin-web or any
    other client is at risk — and nothing here is read by them.

    The whole DTO is sent back on write because the route replaces rather than
    patches; the read that precedes it is what keeps any field we do not use
    from being blanked.
  */
  displayPreferences(id: string, client: string) {
    return this.request<DisplayPreferencesDto>(`/DisplayPreferences/${encodeURIComponent(id)}`, {
      query: { userId: this.userId, client },
    })
  }

  saveDisplayPreferences(id: string, client: string, dto: DisplayPreferencesDto) {
    return this.request<void>(`/DisplayPreferences/${encodeURIComponent(id)}`, {
      method: 'POST',
      query: { userId: this.userId, client },
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dto),
    })
  }

  // ------------------------------------------------------- item metadata

  /** Full-item update — the server replaces the record with what we send. */
  updateItem(itemId: string, item: BaseItemDto) {
    return this.request<void>(`/Items/${itemId}`, {
      method: 'POST',
      body: JSON.stringify(item),
    })
  }

  refreshItem(
    itemId: string,
    opts: { replaceAllMetadata?: boolean; replaceAllImages?: boolean } = {},
  ) {
    return this.request<void>(`/Items/${itemId}/Refresh`, {
      method: 'POST',
      query: {
        metadataRefreshMode: 'FullRefresh',
        imageRefreshMode: 'FullRefresh',
        replaceAllMetadata: opts.replaceAllMetadata ?? false,
        replaceAllImages: opts.replaceAllImages ?? false,
      },
    })
  }

  // ------------------------------------------------- identify and artwork

  /**
   * Asks the metadata providers what they have matching a query.
   *
   * `kind` picks the endpoint rather than being sent as data — the server has
   * a separate path per item type, and `identifyKind` is what decides which
   * one an item gets (and which items get none at all).
   */
  remoteSearch(kind: string, query: unknown) {
    return this.requestArray<RemoteSearchResult>(`/Items/RemoteSearch/${kind}`, {
      method: 'POST',
      body: JSON.stringify(query),
    })
  }

  /**
   * Re-points an item at a chosen match, and re-scrapes it.
   *
   * `replaceAllImages` defaults to false here and to *true* on the server. The
   * flip is deliberate: the controller pairs it with a hardcoded
   * RemoveOldMetadata, so the server's default deletes every image on the item
   * before the providers are asked for replacements. Fixing a wrong match is
   * not a reason to lose a hand-picked poster, so keeping the artwork is the
   * quiet path and replacing it is the one that has to be asked for.
   */
  applyRemoteSearch(
    itemId: string,
    result: RemoteSearchResult,
    opts: { replaceAllImages?: boolean } = {},
  ) {
    return this.request<void>(`/Items/RemoteSearch/Apply/${itemId}`, {
      method: 'POST',
      query: { replaceAllImages: opts.replaceAllImages ?? false },
      body: JSON.stringify(result),
    })
  }

  /**
   * One window of the artwork the providers hold for an item.
   *
   * Always a window. A well-known film has hundreds of backdrops, and the
   * caller has no way to know that before asking.
   */
  async remoteImages(
    itemId: string,
    opts: {
      type: string
      startIndex?: number
      limit?: number
      providerName?: string
      includeAllLanguages?: boolean
    },
  ): Promise<{ Images: RemoteImageInfo[]; TotalRecordCount: number; Providers: string[] }> {
    const res = await this.request<{
      Images?: RemoteImageInfo[] | null
      TotalRecordCount?: number
      Providers?: string[] | null
    }>(`/Items/${itemId}/RemoteImages`, {
      query: {
        type: opts.type,
        startIndex: opts.startIndex,
        limit: opts.limit,
        providerName: opts.providerName,
        includeAllLanguages: opts.includeAllLanguages ?? false,
      },
    })
    // A server whose image providers all failed answers with a body carrying
    // no Images at all, and the grid maps over whatever comes back.
    return {
      Images: res?.Images ?? [],
      TotalRecordCount: res?.TotalRecordCount ?? 0,
      Providers: res?.Providers ?? [],
    }
  }

  downloadRemoteImage(itemId: string, type: string, imageUrl: string) {
    return this.request<void>(`/Items/${itemId}/RemoteImages/Download`, {
      method: 'POST',
      // Through the query builder rather than interpolated: provider urls carry
      // their own query strings, and one folded into ours would arrive as an
      // extra parameter with the image url cut in half.
      query: { type, imageUrl },
    })
  }

  // -------------------------------------------------------------- playback

  /**
   * Downloads `size` bytes of nothing and reports how long they took.
   *
   * This is Jellyfin's own speed test — the route jellyfin-web measures with —
   * and it is deliberately not routed through `request`: the body is binary
   * padding, and `request` would hand it to `JSON.parse`. `cache: 'no-store'`
   * matters for the same reason the test exists: a probe served from the disk
   * cache measures the disk.
   */
  async bitrateTest(size: number, signal?: AbortSignal): Promise<ProbeResult> {
    const started = performance.now()
    const res = await fetch(this.url('/Playback/BitrateTest', { size }), {
      cache: 'no-store',
      headers: { Authorization: authHeader(this.session.token) },
      signal,
    })
    if (!res.ok) {
      if (res.status === 401) reportSessionExpired(this.generation)
      throw new ApiError(`GET /Playback/BitrateTest failed (${res.status})`, res.status, '', true)
    }
    const body = await res.arrayBuffer()
    return { bytes: body.byteLength, elapsedMs: performance.now() - started }
  }

  /**
   * Everything goes in the body, matching the official client. Splitting these
   * across query string and body is a path the server barely exercises, and
   * 10.11 answers some of those combinations with a 500.
   */
  async playbackInfo(
    itemId: string,
    opts: {
      startTimeTicks?: number
      audioStreamIndex?: number
      subtitleStreamIndex?: number
      maxStreamingBitrate?: number
      mediaSourceId?: string
    } = {},
  ): Promise<PlaybackInfoResponse> {
    const body: Record<string, unknown> = {
      UserId: this.userId,
      StartTimeTicks: opts.startTimeTicks ?? 0,
      MaxStreamingBitrate: opts.maxStreamingBitrate ?? 120_000_000,
      EnableDirectPlay: true,
      EnableDirectStream: true,
      EnableTranscoding: true,
      AllowVideoStreamCopy: true,
      AllowAudioStreamCopy: true,
      AutoOpenLiveStream: true,
      /*
        A named subtitle stream means "burn this into the picture". The server
        will not do that while the profile claims this client renders PGS
        itself, so that claim is dropped for exactly these requests.
      */
      DeviceProfile: deviceProfile({ renderPgs: opts.subtitleStreamIndex == null }),
    }
    if (opts.audioStreamIndex != null) {
      body.AudioStreamIndex = opts.audioStreamIndex
      /*
        Direct play serves the original file untouched, so the server ignores
        the requested audio track and the browser plays whatever the container
        lists first — picking a second language appeared to do nothing.

        Direct stream (remux) *can* select a track, so only direct play has to
        go; a remux is still far cheaper than a transcode.
      */
      body.EnableDirectPlay = false
    }
    if (opts.subtitleStreamIndex != null) {
      body.SubtitleStreamIndex = opts.subtitleStreamIndex
      // Burning subtitles into the picture means re-encoding it, so neither
      // passthrough mode can serve this.
      body.EnableDirectPlay = false
      body.EnableDirectStream = false
    }
    if (opts.mediaSourceId) body.MediaSourceId = opts.mediaSourceId

    // A track choice the server will ignore unless the request pins a source.
    const needsSourcePin =
      opts.audioStreamIndex != null || opts.subtitleStreamIndex != null

    const post = (payload: Record<string, unknown>) =>
      this.request<PlaybackInfoResponse>(`/Items/${itemId}/PlaybackInfo`, {
        method: 'POST',
        body: JSON.stringify(payload),
      })

    const attempt = async (payload: Record<string, unknown>) => {
      try {
        return await post(payload)
      } catch (err) {
        // A rejected device profile shouldn't cost the user playback entirely —
        // retry bare and let the server pick its own defaults.
        const { DeviceProfile: _rejected, ...withoutProfile } = payload
        console.warn(
          '[playback] PlaybackInfo failed with our device profile, retrying without it.',
          err,
        )
        return await post(withoutProfile)
      }
    }

    const first = await attempt(body)
    if (!needsSourcePin || opts.mediaSourceId) return first

    /*
      Jellyfin only applies AudioStreamIndex and SubtitleStreamIndex when the
      request also names a MediaSourceId. Without one it answers with the
      source's own defaults — so picking a second language came back as a
      TranscodingUrl carrying the *first* track's index, and the viewer got the
      language they were trying to leave. Nothing errors; the choice is simply
      dropped.

      The id is only knowable from a reply, so the pin costs a second call.
      It is paid solely when a track was actually chosen, which is a deliberate
      act taking seconds of buffering anyway — never on ordinary playback.
    */
    const sourceId = first.MediaSources?.[0]?.Id
    if (!sourceId) return first
    return attempt({ ...body, MediaSourceId: sourceId })
  }

  reportStart(body: Record<string, unknown>) {
    return this.request<void>('/Sessions/Playing', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  }

  reportProgress(body: Record<string, unknown>) {
    return this.request<void>('/Sessions/Playing/Progress', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  }

  reportStopped(body: Record<string, unknown>) {
    return this.request<void>('/Sessions/Playing/Stopped', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  }
}

// ------------------------------------------------------------------- login

/**
 * fetch() rejects with a bare TypeError ("Failed to fetch") for DNS failures,
 * refused connections and mixed content — useless to show a user, so every
 * unauthenticated call routes through here.
 */
async function reachableFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch {
    // The one case worth naming is mixed content, because it is the one where
    // the address is right and nothing about it needs checking.
    throw new ApiError(unreachableMessage(url), 0)
  }
}

export function loginError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return 'Too many sign-in attempts. Please try again later.'
    if (error.status === 401 || error.status === 403) return 'Invalid credentials'
  }
  return 'The server is unavailable. Please try again later.'
}

export async function authenticate(
  serverInput: string,
  username: string,
  password: string,
): Promise<Session> {
  const server = normalizeServer(serverInput)
  const res = await reachableFetch(buildUrl(server, '/Users/AuthenticateByName'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader(),
    },
    body: JSON.stringify({ Username: username, Pw: password }),
  })
  if (res.status === 401) throw new ApiError('Incorrect username or password.', 401)
  if (!res.ok) throw new ApiError(`Sign-in failed (${res.status}).`, res.status)

  const data = (await res.json()) as { AccessToken: string; User: UserDto }
  if (!data.AccessToken || !data.User?.Id) {
    throw new ApiError('The server accepted the sign-in but returned no session.', res.status)
  }
  return {
    server,
    token: data.AccessToken,
    userId: data.User.Id,
    userName: data.User.Name ?? username,
  }
}

export async function publicUsers(serverInput: string): Promise<UserDto[]> {
  const server = normalizeServer(serverInput)
  const res = await reachableFetch(buildUrl(server, '/Users/Public'), {
    headers: { Authorization: authHeader() },
  })
  if (!res.ok) throw new ApiError(`Could not list users (${res.status}).`, res.status)
  return res.json()
}

export async function serverInfo(serverInput: string) {
  const server = normalizeServer(serverInput)
  const res = await reachableFetch(buildUrl(server, '/System/Info/Public'))
  if (!res.ok) {
    throw new ApiError(
      `That address answered, but not like a Jellyfin server (${res.status}).`,
      res.status,
    )
  }
  return res.json() as Promise<{ ServerName: string; Version: string; Id: string }>
}

// ----------------------------------------------------------- device profile

/**
 * Tells the server what this browser can play natively so it direct-plays where
 * possible and only transcodes what it must. Codec support is probed at runtime.
 */
function canPlay(type: string): boolean {
  const el = document.createElement('video')
  return el.canPlayType(type) !== ''
}

export function deviceProfile(opts: { renderPgs?: boolean } = {}) {
  /*
    `renderPgs: false` is how a burn-in is actually requested.

    Declaring `pgssub` as External tells the server this client draws picture
    subtitles itself, and the server believes it: asking for a burn-in with
    that declaration still in the profile comes back as external delivery, the
    transcode carries no `SubtitleStreamIndex`, and the viewer gets nothing at
    all. The declaration has to be withdrawn for the request that wants the
    frames painted — which is the same lever jellyfin-web pulls, where the
    whole profile entry sits behind an off-by-default `subtitlerenderpgs`.
  */
  const supportsHevc =
    canPlay('video/mp4; codecs="hvc1.1.6.L120.90"') ||
    canPlay('video/mp4; codecs="hev1.1.6.L120.90"')
  const supportsAv1 = canPlay('video/mp4; codecs="av01.0.08M.08"')
  const supportsVp9 = canPlay('video/webm; codecs="vp9"')
  /*
    Whether MP4 segments can be fed to Media Source Extensions at all. True in
    every browser that can run hls.js — hls.js's own output is fMP4 — so this
    is a guard against the absence of MSE rather than a real fork, and it
    keeps the TS profile below as a fallback that means something instead of
    dead code.
  */
  const supportsFmp4Hls =
    typeof MediaSource !== 'undefined' &&
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"')

  const mp4Video = ['h264', ...(supportsHevc ? ['hevc'] : []), ...(supportsAv1 ? ['av1'] : [])]

  /*
    ── What may travel inside an HLS segment, which is not what the <video>
       element can decode ────────────────────────────────────────────────

    `canPlay` asks about a codec *in MP4*, and the answer was being reused for
    HLS without noticing that the segments go out as MPEG-TS. They are not the
    same question. Playback here is hls.js feeding Media Source Extensions, so
    a segment has to be demuxed in JavaScript before the browser ever sees a
    frame, and hls.js's transport-stream demuxer only knows AVC and HEVC. AV1
    has no parser there at all.

    What that failure looks like is the reason this went unnoticed for so
    long: the demuxer finds the audio, finds no video track it recognises, and
    carries on. Nothing throws. hls.js reports no error, the media element
    buffers thirty seconds, readyState reaches 4 — and `videoWidth` stays 0
    with not one frame decoded. Measured on two unrelated AV1 files, against
    an H.264 file from the same series and server that played normally.

    fMP4 is the fix and it costs nothing: the server remuxes the same AV1
    stream into MP4 segments instead of TS ones, no re-encode, no quality
    lost. Asking the server to transcode AV1 down to H.264 would also work and
    is what withdrawing the codec outright would get us — it just spends CPU
    on every play to undo an encode that was fine.

    The split mirrors jellyfin-web, which is the reason Jellyfin's own client
    plays these files: it keeps two codec lists and never lets AV1 into the TS
    one. It is stricter than this about HEVC too — TS carries HEVC only on
    Tizen, webOS and Vidaa, never in a desktop browser — and that caution is
    worth copying, because the HEVC-in-TS path here was never verified either.
  */
  const hlsFmp4Video = [...mp4Video]
  const hlsTsVideo = ['h264']

  /*
    ── And the same question asked about the audio ───────────────────────

    `aac,mp3` was the whole list, so a library encoded in anything else had
    its audio re-encoded on every single play. Measured against the library
    this was written for, that is most of it: the files carry five OPUS
    tracks apiece, and every playback came back from the server with
    `TranscodeReasons=AudioCodecNotSupported` — ffmpeg started, the viewer
    waited for it, and the server spent CPU turning Opus into AAC so the
    browser could turn it back into sound it could already decode.

    Opus in fMP4 is the specific gap. It is not a gap in MPEG-TS, where Opus
    genuinely has no home, which is the same two-lists-not-one shape as the
    video codecs above — so the additions go to the fMP4 list only and TS is
    left exactly as it was.

    Each addition is probed rather than assumed, because these are the codecs
    where browsers really do differ: desktop Chrome has no AC-3 or E-AC-3 at
    all, while Safari has both. `MediaSource.isTypeSupported` is the honest
    question to ask, since MSE is literally what hls.js will hand them to —
    `canPlayType` answers for the media element, which is not the path here.

    `aac` and `mp3` stay unconditional. They are what shipped, they work, and
    a probe that answered oddly on some browser would turn a fix into a
    regression for everybody.
  */
  const FMP4_AUDIO_PROBES: Record<string, string> = {
    opus: 'audio/mp4; codecs="opus"',
    flac: 'audio/mp4; codecs="flac"',
    alac: 'audio/mp4; codecs="alac"',
    ac3: 'audio/mp4; codecs="ac-3"',
    eac3: 'audio/mp4; codecs="ec-3"',
  }
  const hlsFmp4Audio = [
    'aac',
    'mp3',
    ...Object.entries(FMP4_AUDIO_PROBES)
      .filter(
        ([, type]) => typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(type),
      )
      .map(([codec]) => codec),
  ]
  const hlsTsAudio = ['aac', 'mp3']

  return {
    MaxStreamingBitrate: 120_000_000,
    MaxStaticBitrate: 100_000_000,
    MusicStreamingTranscodingBitrate: 384_000,
    DirectPlayProfiles: [
      {
        Container: 'mp4,m4v',
        Type: 'Video',
        VideoCodec: mp4Video.join(','),
        AudioCodec: 'aac,mp3,opus,flac,alac',
      },
      {
        Container: 'webm',
        Type: 'Video',
        VideoCodec: [...(supportsVp9 ? ['vp9'] : []), 'vp8', ...(supportsAv1 ? ['av1'] : [])].join(
          ',',
        ),
        AudioCodec: 'vorbis,opus',
      },
      { Container: 'mp3', Type: 'Audio' },
      { Container: 'aac', Type: 'Audio' },
      { Container: 'm4a', AudioCodec: 'aac', Type: 'Audio' },
      { Container: 'flac', Type: 'Audio' },
      { Container: 'webma', Type: 'Audio' },
      { Container: 'opus', Type: 'Audio' },
    ],
    TranscodingProfiles: [
      /*
        First, so the server reaches for it before the TS entry below. Both
        list h264, and Jellyfin takes the first profile that can carry the
        codec it has decided on — which means every HLS stream in a browser
        with MSE goes out as fMP4, and TS is left for the browser that cannot
        take one. That ordering is jellyfin-web's too.
      */
      ...(supportsFmp4Hls
        ? [
            {
              Container: 'mp4',
              Type: 'Video',
              AudioCodec: hlsFmp4Audio.join(','),
              VideoCodec: hlsFmp4Video.join(','),
              Context: 'Streaming',
              Protocol: 'hls',
              MaxAudioChannels: '2',
              MinSegments: 1,
              BreakOnNonKeyFrames: true,
            },
          ]
        : []),
      {
        Container: 'ts',
        Type: 'Video',
        AudioCodec: hlsTsAudio.join(','),
        VideoCodec: hlsTsVideo.join(','),
        Context: 'Streaming',
        Protocol: 'hls',
        MaxAudioChannels: '2',
        MinSegments: 1,
        BreakOnNonKeyFrames: true,
      },
      {
        Container: 'mp4',
        Type: 'Video',
        AudioCodec: 'aac',
        VideoCodec: 'h264',
        Context: 'Static',
        Protocol: 'http',
      },
      {
        Container: 'mp3',
        Type: 'Audio',
        AudioCodec: 'mp3',
        Context: 'Streaming',
        Protocol: 'http',
        MaxAudioChannels: '2',
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      {
        Type: 'VideoAudio',
        Codec: 'aac',
        Conditions: [
          {
            Condition: 'Equals',
            Property: 'IsSecondaryAudio',
            Value: 'false',
            IsRequired: false,
          },
        ],
      },
      {
        Type: 'Video',
        Codec: 'h264',
        Conditions: [
          { Condition: 'NotEquals', Property: 'IsAnamorphic', Value: 'true', IsRequired: false },
          {
            Condition: 'EqualsAny',
            Property: 'VideoProfile',
            Value: 'high|main|baseline|constrained baseline',
            IsRequired: false,
          },
          { Condition: 'LessThanEqual', Property: 'VideoLevel', Value: '52', IsRequired: false },
          {
            Condition: 'NotEquals',
            Property: 'IsInterlaced',
            Value: 'true',
            IsRequired: false,
          },
        ],
      },
    ],
    SubtitleProfiles: [
      { Format: 'vtt', Method: 'External' },
      { Format: 'ass', Method: 'External' },
      { Format: 'ssa', Method: 'External' },
      { Format: 'subrip', Method: 'External' },
      /*
        Declaring this is what stops the server re-encoding the video to paint
        PGS into the frames. Without it the same track comes back as
        `DeliveryMethod: Encode` with direct play refused; with it, as a file.
        Kept in step with the renderer through `PGS_SUBTITLE_PROFILE` — telling
        the server a format is handled when nothing here can draw it would
        leave a viewer with neither subtitles nor a burn-in to fall back to.
      */
      ...(opts.renderPgs === false ? [] : [PGS_SUBTITLE_PROFILE]),
    ],
  }
}
