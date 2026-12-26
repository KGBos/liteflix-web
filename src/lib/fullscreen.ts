/**
 * Fullscreen, including on browsers that only half have it.
 *
 * iPhones have no `requestFullscreen` on ordinary elements. The method is
 * missing rather than refused, so calling it throws straight through a
 * `.catch()`. What they do have is `webkitEnterFullscreen` on the video, which
 * opens Apple's own player over the page.
 */
type AppleVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void }

const pageCanFill = () => typeof document.documentElement.requestFullscreen === 'function'

/** Whether a fullscreen button would do anything here. */
export function canFullscreen(): boolean {
  return pageCanFill() || 'webkitEnterFullscreen' in HTMLVideoElement.prototype
}

/**
 * Fills the screen with the page, keeping our own controls. Does nothing where
 * the page cannot, so it is safe to call without anyone having asked: Apple's
 * player replaces the controls, and should only open from the button.
 */
export async function enterPageFullscreen(): Promise<void> {
  if (!pageCanFill()) return
  await document.documentElement.requestFullscreen().catch(() => {})
}

/** The fullscreen button: out if we are in, otherwise the best way in. */
export function toggleFullscreen(video: HTMLVideoElement | null): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {})
  } else if (pageCanFill()) {
    void enterPageFullscreen()
  } else {
    try {
      ;(video as AppleVideo | null)?.webkitEnterFullscreen?.()
    } catch {
      // Refused until the video has loaded. The button still works after that.
    }
  }
}
