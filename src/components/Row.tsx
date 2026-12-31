import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client/models'
import { CardSkeleton, MediaCard, type CardShape } from './MediaCard'
import { CarouselArrow } from './CarouselArrow'
import { LoadFailure } from './LoadFailure'
import { useCarousel } from '../lib/useCarousel'

interface Props {
  title: string
  items?: BaseItemDto[]
  isLoading?: boolean
  /** Shown instead of the row so a failed fetch isn't mistaken for an empty one. */
  error?: unknown
  onRetry?: () => void
  shape?: CardShape
  eagerImages?: number
  showProgress?: boolean
  /** Given, every card in this row gets a dismiss control. */
  onRemove?: (item: BaseItemDto) => void
}

/**
 * Horizontal carousel with paged arrow scrolling. Rows with nothing in them
 * render nothing at all, so the home page has no empty shelves.
 */
export function Row({
  title,
  items,
  isLoading,
  error,
  onRetry,
  shape = 'poster',
  eagerImages = 0,
  showProgress,
  onRemove,
}: Props) {
  const { scroller, canLeft, canRight, measure, page } = useCarousel(items)

  // A row that failed must say so. Rendering nothing makes a broken request
  // indistinguishable from a library that genuinely has none of this.
  if (error) {
    return (
      <section className="py-3">
        <h2 className="mb-2 px-4 text-base font-semibold text-white/90 sm:px-14 sm:text-lg">
          {title}
        </h2>
        <LoadFailure
          error={error}
          fallback="This row couldn't load."
          onRetry={onRetry}
          className="mx-4 sm:mx-14"
        />
      </section>
    )
  }

  /*
    Defend against a shape we didn't expect. `/Items/Latest` returns a bare
    array while `/Items` returns { Items: [...] }, and getting that wrong once
    crashed the whole page rather than losing one row.
  */
  const list = Array.isArray(items) ? items : []

  if (!isLoading && list.length === 0) return null

  return (
    <section className="group/row relative py-3">
      <h2 className="mb-2 px-4 text-base font-semibold text-white/90 sm:px-14 sm:text-lg">
        {title}
      </h2>

      <div className="relative">
        {canLeft && (
          <CarouselArrow
            side="left"
            label={`Scroll ${title} left`}
            onClick={() => page(-1)}
            className="h-[calc(100%-2.5rem)]"
          />
        )}

        <div
          ref={scroller}
          onScroll={measure}
          className="scrollbar-none flex gap-2.5 overflow-x-auto scroll-smooth px-4 pb-28 -mb-28 sm:px-14"
        >
          {isLoading
            ? Array.from({ length: 8 }, (_, i) => <CardSkeleton key={i} shape={shape} />)
            : list.map((item, index) => (
                <MediaCard
                  key={item.Id}
                  item={item}
                  shape={shape}
                  eagerImage={index < eagerImages}
                  showProgress={showProgress}
                  onRemove={onRemove && (() => onRemove(item))}
                />
              ))}
        </div>

        {canRight && (
          <CarouselArrow
            side="right"
            label={`Scroll ${title} right`}
            onClick={() => page(1)}
            className="h-[calc(100%-2.5rem)]"
          />
        )}
      </div>
    </section>
  )
}
