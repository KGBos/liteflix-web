import locationPattern from '../../recommendations/location-pattern.json'
import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client/models'
import { buildTasteProfile, scoreMatch } from '../lib/taste'

export const VERSION = 1
export const MAX_TITLES = 400
export const MAX_BYTES = 512 * 1024
export const MAX_AGE = 7 * 24 * 60 * 60 * 1000
const ID = /^[a-f0-9]{32}$/i
const SCOPE = /^[a-f0-9]{32}$/i
const LOCATION = new RegExp(locationPattern, 'i')
const EXPORT_QUERIES = new Set(['trending', 'recentlyAdded'])
type Neighbour = [string, number]
export interface Index {
  version: number
  scope: string
  createdAt: number
  neighbours: Record<string, Neighbour[]>
}
type CacheEntry = { queryKey: readonly unknown[]; state: {
  status: string; data: unknown; dataUpdatedAt: number; isInvalidated: boolean
} }

export function validId(id: unknown): id is string {
  return typeof id === 'string' && ID.test(id)
}

function current(createdAt: number, now: number) {
  return Number.isFinite(createdAt) && createdAt <= now && createdAt >= now - MAX_AGE
}

export function parseIndex(text: string, scope: string | null, now = Date.now()): Index | null {
  if (!scope || !SCOPE.test(scope) || text.length > MAX_BYTES) return null
  try {
    const value: Index = JSON.parse(text)
    if (value.version !== VERSION || value.scope !== scope || !current(value.createdAt, now) ||
        !value.neighbours || typeof value.neighbours !== 'object' || Array.isArray(value.neighbours)) return null
    const entries = Object.entries(value.neighbours)
    const ids = new Set(Object.keys(value.neighbours))
    if (!entries.length || entries.length > MAX_TITLES) return null
    for (const [id, neighbours] of entries) {
      if (!validId(id) || !Array.isArray(neighbours) || neighbours.length > 20) return null
      const seen = new Set<string>()
      for (const pair of neighbours) {
        if (!Array.isArray(pair) || pair.length !== 2) return null
        const [other, score] = pair
        if (!ids.has(other) || other === id || seen.has(other) ||
            !Number.isInteger(score) || score < 1 || score > 1000) return null
        seen.add(other)
      }
    }
    return value
  } catch {
    return null
  }
}

function titles(items: readonly BaseItemDto[]) {
  const accepted = new Map<string, BaseItemDto>()
  for (const item of items) {
    if (validId(item?.Id) && (item.Type === 'Movie' || item.Type === 'Series') && typeof item.Name === 'string' && item.Name.trim()) {
      accepted.set(item.Id, item)
    }
  }
  return accepted
}

function clean(value: unknown, limit: number): string {
  // Metadata is free-form. Drop strings that look like URLs or filesystem locations.
  if (typeof value !== 'string' || LOCATION.test(value)) return ''
  return Array.from(value.trim()).slice(0, limit).join('')
}

export function exportMetadata(cache: readonly CacheEntry[], userId: string, scope: string, now = Date.now()) {
  const available = cache.filter(({ queryKey: [kind, user, name], state }) =>
    user === userId && kind === 'itemsRow' && typeof name === 'string' && EXPORT_QUERIES.has(name) &&
    state.status === 'success' && !state.isInvalidated &&
    state.dataUpdatedAt <= now && now - state.dataUpdatedAt < 5 * 60_000 && Array.isArray(state.data))
  const rows = available.flatMap(({ state }) => state.data as BaseItemDto[])
  const items = Array.from(titles(rows), ([id, item]) => ({
    id, title: clean(item.Name, 200), overview: clean(item.Overview, 1800),
    genres: Array.isArray(item.Genres) ? item.Genres.slice(0, 12).map((genre) => clean(genre, 60)) : [],
  })).filter((item) => item.title).slice(0, MAX_TITLES)
  if (!items.length) return null
  return { version: VERSION, scope, createdAt: Math.min(...available.map((entry) => entry.state.dataUpdatedAt)), items }
}

// Keep the existing card behavior and link, without initiating an artwork read.
function textCard(item: BaseItemDto): BaseItemDto {
  return { Id: item.Id, Type: item.Type, Name: item.Name, ProductionYear: item.ProductionYear }
}

export function forYou(index: Index, permitted: BaseItemDto[], played: BaseItemDto[], favorites: BaseItemDto[]) {
  const candidates = titles(permitted)
  const seeds = titles([...played, ...favorites])
  const favoritesById = titles(favorites)
  const profile = buildTasteProfile(played, favorites)
  const ranked = new Map<string, number>()
  for (const id of seeds.keys()) {
    for (const [other, similarity] of index.neighbours[id] ?? []) {
      const item = candidates.get(other)
      if (!item || seeds.has(other) || item.UserData?.Played) continue
      const weight = favoritesById.has(id) ? 2 : 1
      ranked.set(other, (ranked.get(other) ?? 0) + similarity * weight)
    }
  }
  const scores = Array.from(ranked, ([id, similarity]) => {
    const item = candidates.get(id)!
    return { item, score: similarity + (scoreMatch(profile, item).percent ?? 0) }
  })
  return scores.sort((a, b) => b.score - a.score).slice(0, 12).map(({ item }) => textCard(item))
}

export function moreLike(index: Index, id: string, permitted: BaseItemDto[]) {
  const candidates = titles(permitted)
  const scores = new Map((index.neighbours[id] ?? []).filter(([other]) => candidates.has(other)))
  if (!permitted.some((item) => item.Id && scores.has(item.Id) && candidates.has(item.Id))) return permitted
  return [...permitted].sort((a, b) =>
    (scores.get(b.Id ?? '') ?? 0) - (scores.get(a.Id ?? '') ?? 0)).map(textCard)
}
