import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client/models'
import type { JellyfinApi } from '../api'
import { PLAYED_QUERY_KEYS } from '../bulkPlayed'
import { resolvePlayableItem } from '../playback'

/**
 * Where the resume point comes from.
 *
 * The player restarted episodes from zero after leaving and coming straight
 * back. Nothing was wrong with the saving: the progress reports went out, the
 * server stored them, and every shelf in the app showed the right time
 * remaining. The player alone read the position back out of a copy of the item
 * that had been frozen before the viewer watched any of it.
 *
 * So these cover the two halves of how that copy came to exist and go stale,
 * neither of which is visible from the player's own source.
 */

const episode = (id: string, positionTicks?: number): BaseItemDto => ({
  Id: id,
  Type: 'Episode',
  Name: 'An episode',
  ...(positionTicks == null ? {} : { UserData: { PlaybackPositionTicks: positionTicks } }),
})

/** Any call on this is a test failure: these paths must not reach the server. */
const noApi = new Proxy({} as JellyfinApi, {
  get(_target, prop) {
    throw new Error(`Unexpected api.${String(prop)}() call`)
  },
})

const TWENTY_MINUTES_IN_TICKS = 20 * 60 * 10_000_000

describe('resolvePlayableItem', () => {
  /*
    The identity, not just the value. Handing back the argument is what made a
    cached resolution double as a cached item — and so made a frozen resolution
    freeze the watch state travelling inside it.
  */
  it('hands back the very item it was given when that item is already playable', async () => {
    const given = episode('ep1', TWENTY_MINUTES_IN_TICKS)
    await expect(resolvePlayableItem(noApi, given)).resolves.toBe(given)
  })

  it('asks the server for nothing when there is nothing to step down through', async () => {
    // The throwing proxy is the assertion; this fails loudly rather than
    // silently passing if a lookup is ever added to the short-circuit.
    await expect(resolvePlayableItem(noApi, episode('ep1'))).resolves.toBeDefined()
  })

  it('refuses an item with no playable children rather than resolving nothing', async () => {
    const api = {
      items: async () => ({ Items: [] }),
    } as unknown as JellyfinApi
    await expect(
      resolvePlayableItem(api, { Id: 'empty', Type: 'BoxSet', Name: 'Empty set' }),
    ).rejects.toThrow('Empty set')
  })
})

describe('the cache the resume point is read from', () => {
  /** The app's own defaults, as `main.tsx` sets them. */
  const freshClient = () =>
    new QueryClient({
      defaultOptions: { queries: { staleTime: 60 * 1000, retry: false } },
    })

  /** Stands in for the server's record of where the viewer got to. */
  const server = (ticks: number) => {
    const state = { ticks }
    return {
      watch: (to: number) => {
        state.ticks = to
      },
      fetch: async () => episode('ep1', state.ticks),
    }
  }

  it('is put back in play by a stop report, so a later read sees the new position', async () => {
    const client = freshClient()
    const jellyfin = server(0)
    const read = () =>
      client.fetchQuery({ queryKey: ['item', 'user1', 'ep1'], queryFn: jellyfin.fetch })

    expect((await read()).UserData?.PlaybackPositionTicks).toBe(0)

    // Twenty minutes of watching, then the stop report's invalidation.
    jellyfin.watch(TWENTY_MINUTES_IN_TICKS)
    for (const key of PLAYED_QUERY_KEYS) await client.invalidateQueries({ queryKey: [key] })

    expect((await read()).UserData?.PlaybackPositionTicks).toBe(TWENTY_MINUTES_IN_TICKS)
  })

  it('covers the item query, which is where the player now reads the item', () => {
    // The guarantee the test above depends on. Dropping `item` from this list
    // would restore the bug by a different route.
    expect(PLAYED_QUERY_KEYS).toContain('item')
  })

  it('does not cover the frozen resolution, which is why no item may be cached under it', async () => {
    const client = freshClient()
    const jellyfin = server(0)
    // `staleTime: Infinity` is right for *which* episode is playing: a track
    // change re-resolves the stream mid-session and must not land on another
    // one. It is wrong for anything that moves while that episode plays.
    const read = () =>
      client.fetchQuery({
        queryKey: ['playable', 'user1', 'ep1'],
        queryFn: jellyfin.fetch,
        staleTime: Infinity,
      })

    await read()
    jellyfin.watch(TWENTY_MINUTES_IN_TICKS)
    for (const key of PLAYED_QUERY_KEYS) await client.invalidateQueries({ queryKey: [key] })

    // Still zero — the frozen entry outlives the viewing it describes. This is
    // the characterisation of the bug, kept so the reason the player resolves
    // an id here instead of an item does not have to be taken on trust.
    expect((await read()).UserData?.PlaybackPositionTicks).toBe(0)
    expect(PLAYED_QUERY_KEYS).not.toContain('playable')
  })
})
