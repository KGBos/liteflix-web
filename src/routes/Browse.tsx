import { useMemo, useRef, type ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { useInfiniteQuery } from '@tanstack/react-query'
import { MediaCard } from '../components/MediaCard'
import { FilterBar } from '../components/FilterBar'
import { LetterRail } from '../components/LetterRail'
import { useApi } from '../lib/auth'
import {
  NO_FILTERS,
  sortContextFor,
  filterCacheKey,
  isFilterActive,
  letterApplies,
  matchCountLabel,
  toItemsQuery,
  toSortQuery,
} from '../lib/libraryFilters'
import { useFilterParams } from '../lib/useFilterParams'
import { personRedirect } from '../lib/persons'
import { collectionInView } from '../lib/boxSets'
import { useCanManageCollections, useRemoveFromCollection } from '../lib/queries'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { pageTitle } from '../lib/pageTitle'
import { WindowedGrid } from '../components/WindowedGrid'
import { LoadFailure } from '../components/LoadFailure'
import { usePageOnScroll } from '../lib/usePageWalk'

const PAGE_SIZE = 60

/**
 * One grid for "everything by this person / studio / genre", or everything
 * inside one container.
 *
 * Filters arrive as query params so every chip on a detail page is a plain
 * link — shareable, and Back behaves the way people expect. `parentId` is the
 * same idea pointed at a box set, which is why collections need no route of
 * their own. Library now works this way too, which is what lets both pages
 * share one filter bar.
 *
 * Two things here are deliberately not shared with Library:
 *
 * `genre` is the *subject* of this page rather than a filter over it, so no
 * genre list is handed to the bar and no removable genre chip appears — an ×
 * on it would delete the page out from under the viewer.
 *
 * The curated sort is only offered when there is a container to be in order,
 * and is the default there, because a collection that opens alphabetically
 * opens the Lord of the Rings on The Return of the King. Passing the list of
 * sorts that apply here — rather than adding a sixth to the shared one — is
 * what keeps `?sort=curated` meaningful in this context and inert everywhere
 * else, while every sort still round-trips through the URL like the filters do.
 *
 * The person case is the one that is not merely a grid — an actor has a face, a
 * biography and dates — so `/person/:name` renders this component with its own
 * header in place of the title. That keeps one grid rather than two: paging,
 * filters and sorting are written once, here. `/browse?personIds=` is what the
 * cast chips used to link to, so it redirects into that page rather than
 * remaining a second way to see the same filmography.
 */
export interface BrowseProps {
  /** Stands in for the plain title block. The person page puts its header here. */
  heading?: ReactNode
  /**
   * Used only when the URL carries no `personIds` — a hand-typed or shared
   * `/person/{name}` has a name but no id until the person themselves loads.
   */
  fallbackPersonId?: string
}

const GRID_CLASS =
  'grid grid-cols-3 gap-x-2.5 gap-y-6 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8'

export function Browse({ heading, fallbackPersonId }: BrowseProps = {}) {
  const api = useApi()
  const sentinel = useRef<HTMLDivElement>(null)

  /*
    The same reading of the URL Library does, including the scroll reset that
    this page used not to have: the letter picker is on screen from the moment
    a person or genre page opens — `name` is the sort it falls back to — so
    pressing a letter 4,000px down a filmography was the exact blank screen
    Library already guarded against.

    The container decides whether the curated order is on offer, and it is the
    default where it is, because a collection that opens alphabetically opens
    the Lord of the Rings on The Return of the King.
  */
  const { params, filters, sort, sorts, setFilters, setSort } = useFilterParams((p) =>
    sortContextFor(Boolean(p.get('parentId'))),
  )

  // Unconditional, because `personRedirect` is what knows not to fire: the
  // person page renders this same component, and the rule that a person URL
  // never redirects to itself belongs next to the one that builds it.
  const handOff = personRedirect(params)

  const personIds = params.get('personIds') ?? fallbackPersonId ?? undefined
  const studioIds = params.get('studioIds') ?? undefined
  const genreIds = params.get('genreIds') ?? undefined
  const parentId = params.get('parentId') ?? undefined
  const title = params.get('name') || filters.genre || 'Browse'
  useDocumentTitle(pageTitle(title))
  const kind = params.get('kind') ?? ''

  const filterKey = [personIds, studioIds, genreIds, parentId, filterCacheKey(filters)].join('|')

  /*
    This same grid is a filmography, a genre and a library shelf, and none of
    those can have anything taken out of them — so whether a remove control
    belongs on these cards is `collectionInView`'s decision, made from the
    parameters and the viewer's permission together.
  */
  const canManageCollections = useCanManageCollections()
  const collection = collectionInView({ params, canManage: canManageCollections })
  const removeFromCollection = useRemoveFromCollection()

  const currentYear = new Date().getFullYear()
  const filterQuery = toItemsQuery(filters, currentYear)

  const query = useInfiniteQuery({
    queryKey: ['browse', api.userId, filterKey, sort.key],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.items({
        // Inside a container, its own children and nothing deeper: a box set
        // holding a series must list the series, not its 62 episodes. Every
        // other filter is a search of the whole tree.
        parentId,
        recursive: !parentId,
        // Cast credits include episodes; collapsing to series keeps the grid
        // readable rather than listing forty episodes of one show. A
        // collection can hold anything, so it constrains nothing.
        includeItemTypes: parentId ? undefined : ['Movie', 'Series'],
        personIds,
        studioIds,
        genreIds,
        ...filterQuery,
        ...toSortQuery(sort),
        startIndex: pageParam,
        limit: PAGE_SIZE,
        fields: ['Genres', 'Studios', 'Tags', 'ProductionYear', 'PrimaryImageAspectRatio'],
      }),
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + (p.Items?.length ?? 0), 0)
      return loaded < (last.TotalRecordCount ?? 0) ? loaded : undefined
    },
    // Nothing is worth fetching for a page about to be navigated away from.
    enabled:
      !handOff && Boolean(personIds || studioIds || genreIds || filters.genre || parentId),
  })

  const items = useMemo(
    () => query.data?.pages.flatMap((p) => p.Items ?? []) ?? [],
    [query.data],
  )
  const total = query.data?.pages[0]?.TotalRecordCount

  // The page's own genre is not one of the filters a viewer can drop, so it is
  // excluded both when deciding whether filters are what emptied the grid and
  // when the count line says whether it is counting a filtered total.
  const filtered = isFilterActive({ ...filters, genre: '' })

  // Paging on scroll, which stops for good on a refused page rather than asking
  // for it again on every render — see `usePageWalk`.
  const { isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query
  usePageOnScroll(sentinel, query)

  /*
    The same gate the picker is behind, so the two cannot disagree. The rail
    was originally scoped to Library on the assumption that this page holds
    "typically tens of items"; a genre page measured 529 titles, larger than
    most libraries, and a person page is the same grid. One control appearing
    as a dropdown here and as a dropdown plus a rail there was a difference no
    viewer could account for.
  */
  const showRail = letterApplies(sort.key)

  if (handOff) return <Navigate to={handOff} replace />


  return (
    /* The right edge is given back while the rail is there, exactly as Library
       gives it back: at xl:grid-cols-8 the last column's hover-grow reaches
       the rail otherwise, and 56px is not enough for the rail, air and a
       desktop scrollbar together. */
    <div
      className={`px-4 pb-24 pt-24 sm:pl-14 sm:pt-28 ${showRail ? 'sm:pr-20' : 'sm:pr-14'}`}
    >
      <div className="mb-6 flex flex-col gap-4">
        <div>
          {heading ?? (
            <>
              {kind && (
                <p className="text-xs uppercase tracking-wider text-white/40">{kind}</p>
              )}
              <h1 className="text-2xl font-bold sm:text-4xl">{title}</h1>
            </>
          )}
          {/*
            Mounted whatever the count is, and a live region, for the same two
            reasons Library's is: a region inserted together with its own text
            is just another node appearing, and a filter that matched nothing
            has to read "0 titles under Q" rather than removing the only
            sentence that would have said so.
          */}
          <p role="status" className="mt-1 text-sm text-white/45">
            {matchCountLabel(total, { ...filters, genre: '' })}
          </p>
        </div>

        <FilterBar
          filters={filters}
          onFilters={setFilters}
          sortKey={sort.key}
          onSort={setSort}
          sorts={sorts}
        />
      </div>

      {showRail && (
        <LetterRail
          value={filters.letter}
          onSelect={(letter) => setFilters({ ...filters, letter })}
        />
      )}

      {query.isLoading ? (
        <div className={GRID_CLASS}>
          {Array.from({ length: 18 }, (_, i) => (
            <div key={i} className="skeleton aspect-2/3 rounded-lg" />
          ))}
        </div>
      ) : (
        <WindowedGrid items={items} className={GRID_CLASS}>
          {(item) => (
              <div key={item.Id} className="[&>div]:w-full">
                <MediaCard
                  item={item}
                  removeLabel={collection?.name}
                  onRemove={
                    collection && item.Id
                      ? () =>
                          removeFromCollection.mutate({
                            collectionId: collection.id,
                            itemIds: [item.Id!],
                          })
                      : undefined
                  }
                />
              </div>
          )}
        </WindowedGrid>
      )}

      {/*
        "Nothing matched." over a failed request is a claim about the library
        that Liteflix is in no position to make — a filmography that 500s is not
        an actor who has been in nothing. The rows on Home draw this same
        distinction and for the same reason.
      */}
      {!query.isLoading && query.isError && items.length === 0 && (
        <LoadFailure
          error={query.error}
          fallback="These titles couldn't load."
          onRetry={() => void query.refetch()}
        />
      )}

      {!query.isLoading && !query.isError && items.length === 0 && (
        <div className="py-24 text-center">
          <p className="text-white/40">
            {filtered ? 'Nothing here matches those filters.' : 'Nothing matched.'}
          </p>
          {filtered && (
            <button
              type="button"
              // Keeps the genre, which is the page rather than a filter on it.
              onClick={() => setFilters({ ...NO_FILTERS, genre: filters.genre })}
              className="mt-4 rounded bg-accent px-4 py-2 text-sm font-semibold transition hover:bg-accent-hot"
            >
              Clear filters
            </button>
          )}
        </div>
      )}

      <div ref={sentinel} className="h-10" />

      {/* What is on screen is real; only the rest of it is missing. The panel
          stays put while the retry runs — an errored infinite query keeps
          `status: 'error'` through the refetch — so `busy` is the only thing
          that tells the viewer the press landed. */}
      {isFetchNextPageError && (
        <LoadFailure
          error={query.error}
          fallback="Couldn't load the rest of these."
          label="Try again"
          busy={isFetchingNextPage}
          onRetry={() => void fetchNextPage()}
        />
      )}
    </div>
  )
}
