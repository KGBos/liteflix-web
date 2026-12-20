import { useState } from 'react'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import type {
  BaseItemDto,
  LibraryOptions,
  NetworkConfiguration,
  RemoteSearchResult,
  RepositoryInfo,
  UserDto,
  UserPolicy,
} from '@jellyfin/sdk/lib/generated-client/models'
import type { JellyfinApi } from './api'
import { useApi, useAuth } from './auth'
import { runDeviceRevoke, type DeviceScope, type RevokePlan } from './devices'
import { pluginConfigPlan, type PluginRow } from './plugins'
import { buildTasteProfile } from './taste'
import * as seerr from './jellyseerr'
import { autoConnectError, settleConnect } from './jellyseerrConnect'
import { browsableTypes, isBrowsableLibrary, orderedSeasons } from './collections'
import { planResumeRemoval } from './continueWatching'
import { PLAYED_SORT_BY, historyItemsQuery } from './watchHistory'
import { recapButton, recapSeason, type RecapLink } from './yearRecap'
import { PLAYED_QUERY_KEYS, runBulkPlayed, shouldInvalidateAfter } from './bulkPlayed'
import type { BulkPlayedProgress } from './bulkPlayed'
import { itemViewKeys, type RemoteSearchQuery } from './identify'
import { artworkPageRequest } from './artwork'
import { canManageCollections, COLLECTION_QUERY_KEYS } from './boxSets'
import { AVATAR_QUERY_KEYS, prepareAvatarUpload } from './userImages'

// Genres/Studios/Tags are the facets the match score reads, so every list that
// feeds a card has to carry them or the same title would score differently
// depending on where it appeared.
const STANDARD_FIELDS = [
  'Overview',
  'Genres',
  'Studios',
  'Tags',
  'ParentId',
  'PrimaryImageAspectRatio',
  'ProductionYear',
]

export function useViews() {
  const api = useApi()
  return useQuery({
    queryKey: ['views', api.userId],
    queryFn: async () => (await api.views()).Items ?? [],
    staleTime: 10 * 60 * 1000,
  })
}

export function useResume() {
  const api = useApi()
  return useQuery({
    queryKey: ['resume', api.userId],
    queryFn: async () => (await api.resume()).Items ?? [],
  })
}

export function useNextUp() {
  const api = useApi()
  return useQuery({
    queryKey: ['nextUp', api.userId],
    queryFn: async () => (await api.nextUp()).Items ?? [],
  })
}

/**
 * What is coming. Held for a while: an air schedule does not change between
 * one visit to the page and the next, and the list is two hundred items.
 */
export function useUpcoming() {
  const api = useApi()
  return useQuery({
    queryKey: ['upcoming', api.userId],
    queryFn: async () => (await api.upcoming()).Items ?? [],
    staleTime: 30 * 60 * 1000,
  })
}

export function useLatest(parentId?: string, limit = 20) {
  const api = useApi()
  return useQuery({
    queryKey: ['latest', api.userId, parentId, limit],
    queryFn: () => api.latest({ parentId, limit }),
  })
}

/** Generic /Items row — the workhorse behind most home carousels. */
export function useItemsRow(key: string, query: Record<string, unknown>, enabled = true) {
  const api = useApi()
  return useQuery({
    queryKey: ['itemsRow', api.userId, key, query],
    queryFn: async () =>
      (
        await api.items({
          fields: STANDARD_FIELDS,
          ...(query as Record<string, string | number | boolean | string[]>),
        })
      ).Items ?? [],
    enabled,
  })
}

export function useItem(itemId?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['item', api.userId, itemId],
    queryFn: () => api.item(itemId!),
    enabled: Boolean(itemId),
  })
}

/**
 * Trailer files on the server. Only fetched when the item says it has some,
 * so the common case costs no request at all.
 */
export function useLocalTrailers(itemId?: string, count = 0) {
  const api = useApi()
  return useQuery({
    queryKey: ['localTrailers', api.userId, itemId],
    queryFn: () => api.localTrailers(itemId!),
    enabled: Boolean(itemId) && count > 0,
    staleTime: 10 * 60 * 1000,
  })
}

/**
 * Skip ranges for the item being played. Failure is silent by design: a
 * server with no segment data must simply show no buttons.
 */
export function useMediaSegments(itemId?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['segments', itemId],
    queryFn: () => api.mediaSegments(itemId!).catch(() => []),
    enabled: Boolean(itemId),
    staleTime: 30 * 60 * 1000,
    retry: false,
  })
}

/**
 * Every collection (box set) this user can see, in the order a curator would
 * expect to find them.
 *
 * Deliberately one query with no arguments. The home shelf, the nav entry and
 * the collections grid all read it, and they have to agree about whether the
 * server has any at all — a per-caller limit would key them apart and let the
 * nav decide one thing while the shelf decided another.
 */
export function useBoxSets() {
  const api = useApi()
  return useQuery({
    queryKey: ['boxSets', api.userId],
    queryFn: async () =>
      (
        await api.items({
          includeItemTypes: ['BoxSet'],
          recursive: true,
          sortBy: ['SortName'],
          sortOrder: ['Ascending'],
          limit: 100,
          fields: ['ChildCount', 'PrimaryImageAspectRatio'],
        })
      ).Items ?? [],
    staleTime: 5 * 60 * 1000,
  })
}

export function usePlaylists() {
  const api = useApi()
  return useQuery({
    queryKey: ['playlists', api.userId],
    queryFn: () => api.playlists(),
    staleTime: 60 * 1000,
  })
}

export function usePlaylistItems(playlistId?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['playlistItems', api.userId, playlistId],
    queryFn: () => api.playlistItems(playlistId!),
    enabled: Boolean(playlistId),
  })
}

/**
 * Playlist mutations. Every one invalidates both the list and its contents,
 * because adding to a playlist changes its child count as well as its items.
 */
function usePlaylistMutation<T>(fn: (api: JellyfinApi, vars: T) => Promise<unknown>) {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (vars: T) => fn(api, vars),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['playlists'] })
      void qc.invalidateQueries({ queryKey: ['playlistItems'] })
    },
  })
}

export const useCreatePlaylist = () =>
  usePlaylistMutation<{ name: string; itemIds?: string[] }>((api, v) =>
    api.createPlaylist(v.name, v.itemIds ?? []),
  )

export const useAddToPlaylist = () =>
  usePlaylistMutation<{ playlistId: string; itemIds: string[] }>((api, v) =>
    api.addToPlaylist(v.playlistId, v.itemIds),
  )

export const useRemoveFromPlaylist = () =>
  usePlaylistMutation<{ playlistId: string; entryIds: string[] }>((api, v) =>
    api.removeFromPlaylist(v.playlistId, v.entryIds),
  )

export const useMovePlaylistItem = () =>
  usePlaylistMutation<{ playlistId: string; entryId: string; newIndex: number }>((api, v) =>
    api.movePlaylistItem(v.playlistId, v.entryId, v.newIndex),
  )

export const useDeletePlaylist = () =>
  usePlaylistMutation<{ playlistId: string }>((api, v) => api.deletePlaylist(v.playlistId))

/**
 * Collection mutations. All three end the same way, and what they invalidate
 * is spelled out in `COLLECTION_QUERY_KEYS` — the box-set list above all,
 * because a server with none hides the nav entry and the home shelf entirely
 * until that query has seen one.
 */
function useCollectionMutation<T>(fn: (api: JellyfinApi, vars: T) => Promise<unknown>) {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (vars: T) => fn(api, vars),
    onSuccess: () => {
      for (const key of COLLECTION_QUERY_KEYS) {
        void qc.invalidateQueries({ queryKey: [key] })
      }
    },
  })
}

export const useCreateCollection = () =>
  useCollectionMutation<{ name: string; itemIds?: string[] }>((api, v) =>
    api.createCollection(v.name, v.itemIds ?? []),
  )

export const useAddToCollection = () =>
  useCollectionMutation<{ collectionId: string; itemIds: string[] }>((api, v) =>
    api.addToCollection(v.collectionId, v.itemIds),
  )

export const useRemoveFromCollection = () =>
  useCollectionMutation<{ collectionId: string; itemIds: string[] }>((api, v) =>
    api.removeFromCollection(v.collectionId, v.itemIds),
  )

export function useSimilar(itemId?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['similar', api.userId, itemId],
    queryFn: async () => (await api.similar(itemId!)).Items ?? [],
    enabled: Boolean(itemId),
  })
}

export function useSeasons(seriesId?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['seasons', api.userId, seriesId],
    /*
      Ordered here rather than by the caller: every surface that lists seasons
      wants the running order, and the server does not reliably send one.
    */
    queryFn: async () => orderedSeasons((await api.seasons(seriesId!)).Items ?? []),
    enabled: Boolean(seriesId),
  })
}

/** Omitting `seasonId` returns every episode in the series, in order. */
export function useEpisodes(seriesId?: string, seasonId?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['episodes', api.userId, seriesId, seasonId],
    queryFn: async () => {
      if (!seriesId) return []
      return (await api.episodes(seriesId, seasonId)).Items ?? []
    },
    // Only the series is required — gating on the season too meant a series
    // page could never resolve what its Play button should start.
    enabled: Boolean(seriesId),
  })
}

export function useSearch(term: string) {
  const api = useApi()
  const trimmed = term.trim()
  return useQuery({
    queryKey: ['search', api.userId, trimmed],
    queryFn: async () => {
      // Search hints are fast but thin; re-fetch full items so cards have art + user data.
      const hints = await api.searchHints(trimmed)
      const ids = (hints.SearchHints ?? [])
        .map((h) => h.Id)
        .filter((id): id is string => Boolean(id))
      if (ids.length === 0) return [] as BaseItemDto[]
      const full = await api.items({ ids, fields: STANDARD_FIELDS, limit: ids.length })
      // Preserve relevance order from the hint endpoint.
      const byId = new Map((full.Items ?? []).map((i) => [i.Id, i]))
      return ids.map((id) => byId.get(id)).filter((i): i is BaseItemDto => Boolean(i))
    },
    enabled: trimmed.length > 1,
    staleTime: 60 * 1000,
  })
}

/**
 * Search each library separately so results arrive already grouped.
 *
 * One query fanning out in parallel rather than a query per library: that keeps
 * counts available for the filter chips even while a section is hidden, which
 * a component-per-library arrangement could not do without mounting them all.
 */
export function useSearchByLibrary(term: string) {
  const api = useApi()
  const { data: views, isPending: viewsPending } = useViews()
  const libraries = (views ?? []).filter((v) => isBrowsableLibrary(v.CollectionType))
  const trimmed = term.trim()

  return useQuery({
    queryKey: ['searchByLibrary', api.userId, trimmed, libraries.map((v) => v.Id).join(',')],
    queryFn: async () => {
      const groups = await Promise.all(
        libraries.map(async (view) => {
          const res = await api.items({
            parentId: view.Id,
            searchTerm: trimmed,
            recursive: true,
            includeItemTypes: browsableTypes(view.CollectionType),
            limit: 24,
            fields: STANDARD_FIELDS,
          })
          return { view, items: res.Items ?? [], total: res.TotalRecordCount ?? 0 }
        }),
      )
      return groups.filter((g) => g.items.length > 0)
    },
    enabled: trimmed.length > 1 && !viewsPending && libraries.length > 0,
    staleTime: 60 * 1000,
  })
}

// ------------------------------------------------------------- system/admin

export function useCurrentUser() {
  const api = useApi()
  return useQuery({
    queryKey: ['me', api.userId],
    queryFn: () => api.currentUser(),
    staleTime: 5 * 60 * 1000,
  })
}

export function useIsAdmin(): boolean {
  const { data } = useCurrentUser()
  return Boolean(data?.Policy?.IsAdministrator)
}

/** Not the same question as `useIsAdmin` — see `canManageCollections`. */
export function useCanManageCollections(): boolean {
  const { data } = useCurrentUser()
  return canManageCollections(data)
}

/** Admin panels poll, since sessions and task progress change under us. */
export function useSystemInfo() {
  const api = useApi()
  return useQuery({ queryKey: ['systemInfo'], queryFn: () => api.systemInfo() })
}

export function useItemCounts() {
  const api = useApi()
  return useQuery({ queryKey: ['itemCounts'], queryFn: () => api.itemCounts() })
}

export function useAllUsers() {
  const api = useApi()
  return useQuery({ queryKey: ['allUsers'], queryFn: () => api.allUsers() })
}

export function useSessions() {
  const api = useApi()
  return useQuery({
    queryKey: ['sessions'],
    queryFn: () => api.sessions(),
    refetchInterval: 5000,
  })
}

/**
 * The registered devices, which is to say the live access tokens.
 *
 * Not polled. The list only changes when somebody signs in or is signed out,
 * and a refetch under a pointer that is on its way to a revoke button is how
 * the wrong row gets clicked.
 */
export function useDevices(scope: DeviceScope) {
  const api = useApi()
  const isAdmin = useIsAdmin()
  return useQuery({
    queryKey: ['devices', api.userId, isAdmin, scope],
    queryFn: () => api.devices({ isAdmin, scope }),
  })
}

/**
 * Signing devices out, one or a hundred and sixty-seven.
 *
 * Nothing is decided here: what to ask, what order to send it in, and whether
 * the session in this browser just ended are all `runDeviceRevoke`'s, where
 * they are tested. The only thing this adds is what to do about the answer —
 * and when the token this app is holding has been revoked, the honest move is
 * to sign out locally rather than refetch with a credential that is now dead.
 */
export function useRevokeDevices() {
  const api = useApi()
  const qc = useQueryClient()
  const { signOut } = useAuth()
  return useMutation({
    mutationFn: (plan: RevokePlan) =>
      runDeviceRevoke({
        plan,
        revoke: (id) => api.revokeDevice(id),
        confirm: (message) => globalThis.confirm(message),
      }),
    onSuccess: (outcome) => {
      if (outcome.endedSession) {
        signOut()
        return
      }
      qc.invalidateQueries({ queryKey: ['devices'] })
      qc.invalidateQueries({ queryKey: ['sessions'] })
    },
  })
}

export function useScheduledTasks() {
  const api = useApi()
  return useQuery({
    queryKey: ['scheduledTasks'],
    queryFn: () => api.scheduledTasks(),
    refetchInterval: 5000,
  })
}

export function useActivityLog(limit = 20) {
  const api = useApi()
  return useQuery({
    queryKey: ['activityLog', limit],
    queryFn: async () => (await api.activityLog(limit)).Items ?? [],
    refetchInterval: 30_000,
  })
}

export function useRunTask() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (taskId: string) => api.runTask(taskId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['scheduledTasks'] }),
  })
}

export function useRefreshLibraries() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => api.refreshLibraries(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['scheduledTasks'] }),
  })
}

// --------------------------------------------------------- user management

/** Every user mutation ends the same way: refresh the list. */
function useUserMutation<TArgs>(fn: (api: JellyfinApi, args: TArgs) => Promise<unknown>) {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: TArgs) => fn(api, args),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['allUsers'] })
      qc.invalidateQueries({ queryKey: ['me'] })
    },
  })
}

export const useCreateUser = () =>
  useUserMutation<{ name: string; password?: string }>((api, a) =>
    api.createUser(a.name, a.password),
  )

export const useDeleteUser = () =>
  useUserMutation<{ userId: string }>((api, a) => api.deleteUser(a.userId))

export const useUpdateUser = () =>
  useUserMutation<{ userId: string; user: UserDto }>((api, a) =>
    api.updateUser(a.userId, a.user),
  )

export const useUpdateUserPolicy = () =>
  useUserMutation<{ userId: string; policy: UserPolicy }>((api, a) =>
    api.updateUserPolicy(a.userId, a.policy),
  )

export const useSetUserPassword = () =>
  useUserMutation<{ userId: string; password: string }>((api, a) =>
    api.setUserPassword(a.userId, a.password),
  )

export const useResetUserPassword = () =>
  useUserMutation<{ userId: string }>((api, a) => api.resetUserPassword(a.userId))

/**
 * Everything a changed profile picture moves.
 *
 * The invalidation is the feature, not housekeeping. `/UserImage` is cached
 * against the `PrimaryImageTag` in the URL, so until the queries carrying that
 * tag have been asked again, every avatar in the app goes on rendering the URL
 * it already has — and the browser answers that from cache. The upload looks
 * like it did nothing, with no error to suggest otherwise.
 */
function useAvatarMutation<TArgs extends object>(
  fn: (api: JellyfinApi, args: TArgs & { isAdmin: boolean }) => Promise<unknown>,
) {
  const api = useApi()
  const isAdmin = useIsAdmin()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: TArgs) => fn(api, { ...args, isAdmin }),
    onSuccess: () => {
      for (const key of AVATAR_QUERY_KEYS) {
        qc.invalidateQueries({ queryKey: [key] })
      }
    },
  })
}

/**
 * Sets a profile picture from a file the viewer chose.
 *
 * The file is scaled down first: the user-image route does no resizing, so
 * whatever is stored is what every viewer downloads to draw at 32 pixels.
 */
export const useSetUserImage = () =>
  useAvatarMutation<{ userId: string; file: File }>(async (api, a) => {
    const upload = await prepareAvatarUpload(a.file)
    return api.uploadUserImage({ isAdmin: a.isAdmin, userId: a.userId, ...upload })
  })

export const useRemoveUserImage = () =>
  useAvatarMutation<{ userId: string }>((api, a) =>
    api.deleteUserImage({ isAdmin: a.isAdmin, userId: a.userId }),
  )

// ------------------------------------------------------------ logs, network

export function useLogFiles() {
  const api = useApi()
  return useQuery({ queryKey: ['logFiles'], queryFn: () => api.logFiles() })
}

export function useLogFile(name?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['logFile', name],
    queryFn: () => api.logFile(name!),
    enabled: Boolean(name),
    // Logs are read for debugging; a stale view is worse than a refetch.
    staleTime: 0,
  })
}

export function useNetworkConfig() {
  const api = useApi()
  return useQuery({ queryKey: ['networkConfig'], queryFn: () => api.networkConfig() })
}

export function useSaveNetworkConfig() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (config: NetworkConfiguration) => api.saveNetworkConfig(config),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['networkConfig'] }),
  })
}

// -------------------------------------------------- server configuration

/**
 * Config sections are all read-modify-write against one document, so each
 * pairs a query with a save mutation that invalidates it.
 */
function useConfigSection<T>(
  key: string,
  read: (api: JellyfinApi) => Promise<T>,
  write: (api: JellyfinApi, value: T) => Promise<unknown>,
) {
  const api = useApi()
  const qc = useQueryClient()
  const query = useQuery({ queryKey: [key], queryFn: () => read(api) })
  const save = useMutation({
    mutationFn: (value: T) => write(api, value),
    onSuccess: () => qc.invalidateQueries({ queryKey: [key] }),
  })
  return { query, save }
}

export const useServerConfig = () =>
  useConfigSection('serverConfig', (a) => a.serverConfig(), (a, v) => a.saveServerConfig(v))

export const useEncodingConfig = () =>
  useConfigSection('encodingConfig', (a) => a.encodingConfig(), (a, v) => a.saveEncodingConfig(v))

export const useBranding = () =>
  useConfigSection('branding', (a) => a.branding(), (a, v) => a.saveBranding(v))

export function useCultures() {
  const api = useApi()
  return useQuery({
    queryKey: ['cultures'],
    queryFn: () => api.cultures(),
    staleTime: Infinity,
  })
}

export function useCountries() {
  const api = useApi()
  return useQuery({
    queryKey: ['countries'],
    queryFn: () => api.countries(),
    staleTime: Infinity,
  })
}

export function useLocalizationOptions() {
  const api = useApi()
  return useQuery({
    queryKey: ['localizationOptions'],
    queryFn: () => api.localizationOptions(),
    staleTime: Infinity,
  })
}

// ------------------------------------------------------------- libraries

export function useVirtualFolders() {
  const api = useApi()
  return useQuery({ queryKey: ['virtualFolders'], queryFn: () => api.virtualFolders() })
}

function useLibraryMutation<TArgs>(fn: (api: JellyfinApi, args: TArgs) => Promise<unknown>) {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: TArgs) => fn(api, args),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['virtualFolders'] })
      qc.invalidateQueries({ queryKey: ['views'] })
    },
  })
}

export const useAddLibrary = () =>
  useLibraryMutation<{
    name: string
    collectionType?: string
    paths: string[]
    libraryOptions?: LibraryOptions
  }>((api, a) => api.addLibrary(a))

export const useRemoveLibrary = () =>
  useLibraryMutation<{ name: string }>((api, a) => api.removeLibrary(a.name))

export const useRenameLibrary = () =>
  useLibraryMutation<{ name: string; newName: string }>((api, a) =>
    api.renameLibrary(a.name, a.newName),
  )

export const useSaveLibraryOptions = () =>
  useLibraryMutation<{ id: string; libraryOptions: LibraryOptions }>((api, a) =>
    api.saveLibraryOptions(a.id, a.libraryOptions),
  )

export const useAddLibraryPath = () =>
  useLibraryMutation<{ name: string; path: string }>((api, a) => api.addLibraryPath(a.name, a.path))

export const useRemoveLibraryPath = () =>
  useLibraryMutation<{ name: string; path: string }>((api, a) =>
    api.removeLibraryPath(a.name, a.path),
  )

export function useDirectoryContents(path?: string) {
  const api = useApi()
  return useQuery({
    queryKey: ['directory', path],
    queryFn: () => (path ? api.directoryContents(path) : api.drives()),
  })
}

// ------------------------------------------------------- plugins, api keys

export function usePlugins() {
  const api = useApi()
  return useQuery({ queryKey: ['plugins'], queryFn: () => api.plugins() })
}

export function useUninstallPlugin() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (pluginId: string) => api.uninstallPlugin(pluginId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['plugins'] }),
  })
}

/**
 * A plugin's settings, for the detail view.
 *
 * Whether to ask at all is `pluginConfigPlan`'s answer, not this hook's: the
 * endpoint only exists for a plugin the server has loaded, and firing a
 * request that is known to come back 404 costs a round trip to learn nothing.
 * Keeping the decision in the hook rather than in the panel means a second
 * screen that wants a plugin's settings gets it for free.
 */
export function usePluginConfiguration(row: PluginRow | null) {
  const api = useApi()
  const isAdmin = useIsAdmin()
  const plan = row ? pluginConfigPlan(row) : null
  return useQuery({
    queryKey: ['pluginConfiguration', row?.id, isAdmin],
    queryFn: () => api.pluginConfiguration({ isAdmin, pluginId: row?.id ?? '' }),
    enabled: Boolean(plan?.fetch),
  })
}

export function useSavePluginConfiguration() {
  const api = useApi()
  const isAdmin = useIsAdmin()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: { pluginId: string; config: unknown }) =>
      api.savePluginConfiguration({ isAdmin, ...args }),
    onSuccess: (_result, args) =>
      qc.invalidateQueries({ queryKey: ['pluginConfiguration', args.pluginId] }),
  })
}

export function useSetPluginEnabled() {
  const api = useApi()
  const isAdmin = useIsAdmin()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: { pluginId: string; version: string; enable: boolean }) =>
      api.setPluginEnabled({ isAdmin, ...args }),
    // The status the server reports only moves at a restart, so the list is
    // refetched to show what it now says rather than to show the change.
    onSuccess: () => qc.invalidateQueries({ queryKey: ['plugins'] }),
  })
}

export function usePackages() {
  const api = useApi()
  return useQuery({
    queryKey: ['packages'],
    queryFn: () => api.packages(),
    staleTime: 5 * 60 * 1000,
  })
}

export function useInstallPackage() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: {
      name: string
      version?: string
      repositoryUrl?: string
      assemblyGuid?: string
    }) => api.installPackage(args.name, args),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['plugins'] })
      qc.invalidateQueries({ queryKey: ['systemInfo'] })
    },
  })
}

export function useRepositories() {
  const api = useApi()
  return useQuery({ queryKey: ['repositories'], queryFn: () => api.repositories() })
}

export function useSaveRepositories() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (repos: RepositoryInfo[]) => api.saveRepositories(repos),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['repositories'] })
      qc.invalidateQueries({ queryKey: ['packages'] })
    },
  })
}

export function useApiKeys() {
  const api = useApi()
  return useQuery({
    queryKey: ['apiKeys'],
    queryFn: async () => (await api.apiKeys()).Items ?? [],
  })
}

function useApiKeyMutation<TArgs>(fn: (api: JellyfinApi, args: TArgs) => Promise<unknown>) {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: TArgs) => fn(api, args),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['apiKeys'] }),
  })
}

export const useCreateApiKey = () => useApiKeyMutation<{ app: string }>((a, x) => a.createApiKey(x.app))
export const useRevokeApiKey = () => useApiKeyMutation<{ key: string }>((a, x) => a.revokeApiKey(x.key))

// ---------------------------------------------------------- item metadata

export function useUpdateItem() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ itemId, item }: { itemId: string; item: BaseItemDto }) =>
      api.updateItem(itemId, item),
    onSuccess: (_d, { itemId }) => invalidateItemViews(qc, api.userId, itemId),
  })
}

/** Everything drawn from an item's own metadata or artwork. See itemViewKeys. */
function invalidateItemViews(
  qc: ReturnType<typeof useQueryClient>,
  userId: string | undefined,
  itemId: string,
) {
  for (const queryKey of itemViewKeys(userId, itemId)) {
    qc.invalidateQueries({ queryKey })
  }
}

export function useRefreshItem() {
  const api = useApi()
  return useMutation({
    mutationFn: ({
      itemId,
      ...opts
    }: {
      itemId: string
      replaceAllMetadata?: boolean
      replaceAllImages?: boolean
    }) => api.refreshItem(itemId, opts),
  })
}

// ------------------------------------------------- identify and artwork

/**
 * A lookup against the metadata providers.
 *
 * A mutation rather than a query even though it reads nothing: it is a POST
 * the admin fires deliberately, and caching "what did the providers say about
 * this name" would hand back stale matches to someone who has just corrected
 * their spelling.
 */
export function useRemoteSearch() {
  const api = useApi()
  return useMutation({
    mutationFn: ({ kind, query }: { kind: string; query: RemoteSearchQuery }) =>
      api.remoteSearch(kind, query),
  })
}

/**
 * Applies a chosen match. See `applyWarnings` for what the server does with
 * it — this is the destructive half of the feature.
 */
export function useApplyRemoteSearch() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({
      itemId,
      result,
      replaceAllImages,
    }: {
      itemId: string
      result: RemoteSearchResult
      replaceAllImages?: boolean
    }) => api.applyRemoteSearch(itemId, result, { replaceAllImages }),
    onSuccess: (_d, { itemId }) => invalidateItemViews(qc, api.userId, itemId),
  })
}

/**
 * One page of candidate artwork.
 *
 * `placeholderData` keeps the page you are looking at on screen while the next
 * one loads. Without it the grid empties and the dialog jumps to the height of
 * a spinner, which on a slow provider is most of the time spent paging.
 */
export function useRemoteImages(
  itemId: string | undefined,
  opts: { type: string; page: number; providerName?: string; includeAllLanguages?: boolean },
  enabled = true,
) {
  const api = useApi()
  const window = artworkPageRequest(opts.page)
  return useQuery({
    queryKey: [
      'remoteImages',
      itemId,
      opts.type,
      window.startIndex,
      opts.providerName ?? '',
      Boolean(opts.includeAllLanguages),
    ],
    queryFn: () =>
      api.remoteImages(itemId!, {
        type: opts.type,
        ...window,
        providerName: opts.providerName,
        includeAllLanguages: opts.includeAllLanguages,
      }),
    enabled: Boolean(itemId) && enabled,
    placeholderData: (previous) => previous,
    staleTime: 5 * 60 * 1000,
  })
}

export function useDownloadRemoteImage() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ itemId, type, imageUrl }: { itemId: string; type: string; imageUrl: string }) =>
      api.downloadRemoteImage(itemId, type, imageUrl),
    // The item's ImageTags change, and every poster url on screen is built
    // from a tag — so this is what actually swaps the picture, not just the
    // record behind it.
    onSuccess: (_d, { itemId }) => invalidateItemViews(qc, api.userId, itemId),
  })
}

// ----------------------------------------------------------- taste profile

const TASTE_FIELDS = ['Genres', 'Studios', 'Tags']

/**
 * One fetch of what the user has watched and favourited, folded into a taste
 * profile. Cached for the session — it only shifts as they watch more.
 */
export function useTasteProfile() {
  const api = useApi()
  return useQuery({
    queryKey: ['tasteProfile', api.userId],
    queryFn: async () => {
      const [played, favourites] = await Promise.all([
        api.items({
          includeItemTypes: ['Movie', 'Series'],
          recursive: true,
          isPlayed: true,
          // The same sort the history page asks for, from the same constant:
          // "most recently watched first" is one fact about the server's enum,
          // and two spellings of it is one spelling waiting to drift.
          sortBy: [PLAYED_SORT_BY],
          sortOrder: ['Descending'],
          limit: 150,
          fields: TASTE_FIELDS,
          enableImages: false,
        }),
        api.items({
          includeItemTypes: ['Movie', 'Series'],
          recursive: true,
          isFavorite: true,
          limit: 100,
          fields: TASTE_FIELDS,
          enableImages: false,
        }),
      ])
      return buildTasteProfile(played.Items ?? [], favourites.Items ?? [])
    },
    staleTime: 15 * 60 * 1000,
  })
}

/**
 * The year-in-review link, or nothing at all for the ten months it does not
 * exist.
 *
 * The clock is read once, here, and handed to `recapButton` — which owns every
 * part of the answer: whether it is the season, which year that means, and
 * whether the account has anything in it worth a recap. Callers render what
 * comes back or render nothing, so there is no second opinion about December
 * anywhere in the tree.
 *
 * The probe is one page of played items and only runs in season, so eleven
 * months of the year this hook costs a request nobody makes.
 */
export function useRecapLink(): RecapLink | null {
  const api = useApi()
  // Fixed at mount. A `new Date()` evaluated on every render would make this
  // hook a new answer each time and, once a year, change it mid-session.
  const [now] = useState(() => new Date())
  const season = recapSeason(now)

  const probe = useQuery({
    queryKey: ['recapProbe', api.userId],
    queryFn: async () => (await api.items(historyItemsQuery(0))).Items ?? [],
    enabled: season !== null,
    staleTime: 60 * 60 * 1000,
  })

  return recapButton({ now, probeItems: probe.data })
}

// -------------------------------------------------------------- jellyseerr

/**
 * Whether Jellyseerr is reachable and whether this browser has a session.
 * Both fail softly: the request UI simply doesn't appear.
 */
export function useJellyseerrSession() {
  const api = useApi()
  return useQuery({
    // Keyed by user: switching accounts must not reuse a cached session.
    queryKey: ['seerrSession', api.userId],
    queryFn: async () => {
      // If sign-in is mid-flight, wait for it. Reading now would see the gap
      // between the old cookie being cleared and the new one arriving, and
      // cache a "not signed in" for someone who is about to be.
      await settleConnect()

      // Public settings need no session, so this separates "not wired up" from
      // "wired up but not signed in".
      await seerr.publicSettings()
      try {
        const user = await seerr.currentUser()

        // The cookie is per-browser. If it belongs to somebody else, drop it
        // rather than letting this person request against their account.
        if (
          !seerr.sessionBelongsTo(user, {
            userId: api.session.userId,
            userName: api.session.userName,
          })
        ) {
          await seerr.signOut().catch(() => {})
          return { reachable: true, user: null, wrongAccount: true, autoError: null }
        }

        return { reachable: true, user, wrongAccount: false, autoError: null }
      } catch {
        // Surface why the automatic attempt failed, if it did — otherwise the
        // prompt to sign in gives no clue what went wrong.
        return {
          reachable: true,
          user: null,
          wrongAccount: false,
          autoError: autoConnectError(),
        }
      }
    },
    retry: false,
    // Short: a cached "not signed in" that outlives the actual state is exactly
    // the failure this had.
    staleTime: 30 * 1000,
  })
}

export function useRuntimeConfig() {
  const api = useApi()
  return useQuery({
    queryKey: ['runtimeConfig', api.session.userId, api.session.token],
    queryFn: () => seerr.runtimeConfig({ token: api.session.token }),
    retry: false,
    staleTime: 60 * 1000,
  })
}

export function useSaveRuntimeConfig() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (config: Partial<seerr.RuntimeConfig>) =>
      seerr.saveRuntimeConfig(config, {
        server: api.session.server,
        token: api.session.token,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['runtimeConfig'] })
      qc.invalidateQueries({ queryKey: ['seerrSession'] })
      qc.invalidateQueries({ queryKey: ['seerrSearch'] })
    },
  })
}

export function useJellyseerrSignIn() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ username, password }: { username: string; password: string }) =>
      seerr.signIn(username, password),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['seerrSession'] }),
  })
}

export function useJellyseerrSignOut() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => seerr.signOut(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['seerrSession'] }),
  })
}

export function useJellyseerrSearch(term: string, enabled: boolean) {
  const trimmed = term.trim()
  return useQuery({
    queryKey: ['seerrSearch', trimmed],
    queryFn: () => seerr.search(trimmed),
    enabled: enabled && trimmed.length > 1,
    retry: false,
    staleTime: 60 * 1000,
  })
}

/**
 * The details behind one Jellyseerr result, fetched when the dialog opens.
 *
 * Not folded into the search query: the search answers in one request for the
 * whole page of results, and pulling details for twenty cards to serve the one
 * somebody might open would be twenty requests to Jellyseerr per keystroke.
 *
 * `staleTime` is long because this is TMDB metadata, which does not move —
 * except for `mediaInfo`, which does, so a successful request invalidates it.
 */
export function useJellyseerrDetails(
  mediaType: 'movie' | 'tv',
  tmdbId: number | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['seerrDetails', mediaType, tmdbId],
    queryFn: () => seerr.details(mediaType, tmdbId as number),
    enabled: enabled && tmdbId !== null,
    retry: false,
    staleTime: 5 * 60 * 1000,
  })
}

export function useRequestMedia() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (payload: seerr.RequestPayload) => seerr.requestMedia(payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['seerrSearch'] })
      // The per-season status the dialog reads lives on the details, so a
      // request that is not followed by this leaves the season it just asked
      // for still offering itself as unrequested.
      qc.invalidateQueries({ queryKey: ['seerrDetails'] })
    },
  })
}

/**
 * Marking anything played changes counts and progress across the whole app —
 * home rows, next up, the episode list — so this invalidates broadly rather
 * than trying to predict what moved.
 */
export function useTogglePlayed() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ itemId, played }: { itemId: string; played: boolean }) =>
      api.setPlayed(itemId, played),
    onSuccess: () => {
      for (const key of PLAYED_QUERY_KEYS) {
        qc.invalidateQueries({ queryKey: [key] })
      }
    },
  })
}

/**
 * Marking every episode of a season or a series in one press.
 *
 * There is no bulk playstate route, so this is a fan-out: fetch the episode
 * list, work out which of them actually need writing, then send them a few at
 * a time. All of the decisions — what to skip, how to batch, whether to ask
 * first, what to say afterwards — live in `bulkPlayed.ts` where they are
 * tested; nothing here chooses anything.
 *
 * The mutation resolves to an outcome rather than throwing on failure, because
 * "40 of 62 worked" is a result the viewer has to see, not an error to swallow.
 * The caches are refetched on a partial run for the same reason: the badges
 * must show the half-marked truth rather than an optimistic guess.
 */
export function useBulkPlayed() {
  const api = useApi()
  const qc = useQueryClient()
  const [progress, setProgress] = useState<BulkPlayedProgress | null>(null)

  const mutation = useMutation({
    mutationFn: ({ item, played }: { item: BaseItemDto; played: boolean }) =>
      runBulkPlayed({
        item,
        played,
        listEpisodes: async (seriesId, seasonId) =>
          (await api.episodes(seriesId, seasonId)).Items ?? [],
        mark: (id, next) => api.setPlayed(id, next),
        confirm: (message) => globalThis.confirm(message),
        onProgress: setProgress,
      }),
    onSettled: (outcome) => {
      setProgress(null)
      if (!shouldInvalidateAfter(outcome)) return
      for (const key of PLAYED_QUERY_KEYS) {
        qc.invalidateQueries({ queryKey: [key] })
      }
    },
  })

  return { ...mutation, progress }
}

/**
 * Taking something off Continue Watching.
 *
 * Optimistic because the row is the whole point of the button: a round trip
 * plus a refetch is long enough that the card is still there when the pointer
 * leaves, and the only reading of that is that nothing happened. The snapshot
 * taken before the write is what puts the card back — in its old position —
 * if the server refuses.
 *
 * Invalidation is deliberately narrow. Only the resume position changed, so
 * Next Up (a different query, answering "what episode is next" from played
 * state) must not be disturbed, and nor must anything that shows watched
 * badges. `useTogglePlayed` invalidates broadly for the opposite reason: it
 * really does change counts everywhere.
 */
export function useRemoveFromResume() {
  const api = useApi()
  const qc = useQueryClient()
  const key = ['resume', api.userId]

  return useMutation({
    mutationFn: (itemId: string) => api.clearResumePosition(itemId),
    onMutate: async (itemId: string) => {
      // A resume fetch already in flight would land after the optimistic write
      // and put the dismissed card straight back.
      await qc.cancelQueries({ queryKey: key })
      const plan = planResumeRemoval(qc.getQueryData<BaseItemDto[]>(key), itemId)
      if (plan.changed) qc.setQueryData(key, plan.next)
      return plan
    },
    onError: (_err, _itemId, plan) => {
      if (plan?.changed) qc.setQueryData(key, plan.rollback)
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: key })
    },
  })
}

export function useToggleFavorite() {
  const api = useApi()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ itemId, favorite }: { itemId: string; favorite: boolean }) =>
      api.setFavorite(itemId, favorite),
    onSuccess: (_data, { itemId }) => {
      qc.invalidateQueries({ queryKey: ['item', api.userId, itemId] })
      qc.invalidateQueries({ queryKey: ['itemsRow'] })
    },
  })
}
