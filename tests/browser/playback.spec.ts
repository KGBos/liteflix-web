import { fileURLToPath } from 'node:url'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

const origin = 'http://127.0.0.1:4173'
const watch = '/watch/movie'
const ticksPerSecond = 10_000_000
const cue = 'Synthetic subtitle'

function media(name: string) {
  return fileURLToPath(new URL('./media/' + name, import.meta.url))
}

async function mockJellyfin(context: BrowserContext, hls = false, rejectUncapped = false) {
  const requestedCaps: number[] = []
  let position = 0
  let failedSegments = 0
  let segmentUnavailable = hls

  await context.addInitScript(({ server, maxBitrate }) => {
    localStorage.setItem('liteflix.session', JSON.stringify({
      server, userId: 'viewer', userName: 'Test Viewer', token: 'fixture-token',
    }))
    localStorage.setItem('liteflix.settings', JSON.stringify({ maxBitrate }))
  }, { server: origin + '/jellyfin', maxBitrate: rejectUncapped ? 0 : 120_000_000 })
  await context.routeWebSocket('**/*', () => {})
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/jellyfin/')) return route.continue()

    const path = url.pathname.slice('/jellyfin'.length)
    if (path === '/Items/movie') {
      return route.fulfill({ json: {
        Id: 'movie', Name: 'Synthetic Movie', Type: 'Movie',
        RunTimeTicks: (hls ? 15 : 45) * ticksPerSecond,
        UserData: { PlaybackPositionTicks: position },
      } })
    }
    if (path === '/Playback/BitrateTest' && rejectUncapped) return route.abort()
    if (path === '/Items/movie/PlaybackInfo') {
      const cap = route.request().postDataJSON().MaxStreamingBitrate
      requestedCaps.push(cap)
      if (rejectUncapped && cap !== 8_000_000) {
        return route.fulfill({ json: { MediaSources: [] } })
      }
      return route.fulfill({ json: {
        PlaySessionId: 'playback',
        MediaSources: [hls ? {
          Id: 'source', SupportsTranscoding: true, TranscodingSubProtocol: 'hls',
          TranscodingUrl: '/Videos/movie/stream.m3u8',
        } : {
          Id: 'source', Container: 'webm', SupportsDirectPlay: true,
          MediaStreams: [{
            Type: 'Subtitle', Codec: 'webvtt', Index: 2,
            Language: 'eng', DisplayTitle: 'English', IsTextSubtitleStream: true,
          }],
        }],
      } })
    }
    if (path === '/Videos/movie/stream.webm') {
      // Vite serves the checked-in file and handles the browser's byte ranges.
      const response = await route.fetch({ url: origin + '/tests/browser/media/playback.webm' })
      return route.fulfill({ response })
    }
    if (path === '/Videos/movie/source/Subtitles/2/0/Stream.vtt') {
      return route.fulfill({
        contentType: 'text/vtt',
        body: 'WEBVTT\n\n00:00:00.000 --> 00:00:40.000\n' + cue + '\n',
      })
    }
    if (path === '/Videos/movie/stream.m3u8') {
      return route.fulfill({ path: media('stream.m3u8'), contentType: 'application/vnd.apple.mpegurl' })
    }
    if (/^\/Videos\/movie\/segment[0-2]\.ts$/.test(path)) {
      if (path.endsWith('/segment1.ts') && segmentUnavailable) {
        failedSegments += 1
        return route.abort('internetdisconnected')
      }
      return route.fulfill({ path: media(path.split('/').at(-1)!), contentType: 'video/mp2t' })
    }
    if (path.startsWith('/Sessions/Playing')) {
      const report = route.request().postDataJSON()
      if (report.ItemId === 'movie' && report.PositionTicks > 0) position = report.PositionTicks
      return route.fulfill({ status: 204 })
    }
    return route.fulfill({ status: 404 })
  })

  return {
    requestedCaps,
    position: () => position / ticksPerSecond,
    failedSegments: () => failedSegments,
    restoreNetwork: () => { segmentUnavailable = false },
  }
}

async function presentedFrame(page: Page) {
  return page.locator('video').evaluate((video: HTMLVideoElement) => new Promise<{
    time: number
    frames: number
  }>(resolve => {
    video.requestVideoFrameCallback((_, frame) => {
      resolve({ time: frame.mediaTime, frames: frame.presentedFrames })
    })
  }))
}

test('plays decoded frames, displays subtitles, seeks and resumes in a new tab', async ({ context, page }) => {
  const jellyfin = await mockJellyfin(context)
  await page.goto(watch)

  const first = await presentedFrame(page)
  const next = await presentedFrame(page)
  expect(next.frames).toBeGreaterThan(first.frames)
  expect(next.time).toBeGreaterThan(first.time)

  await page.keyboard.press('c')
  const video = page.locator('video')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => {
    const track = element.textTracks[0]
    return track?.mode === 'showing' && (track.activeCues?.[0] as VTTCue | undefined)?.text
  })).toBe(cue)

  const beforeSeek = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await presentedFrame(page)).time).toBeGreaterThan(beforeSeek + 8)

  await page.keyboard.press('k')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true)
  const pausedAt = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
  await expect.poll(jellyfin.position).toBeCloseTo(pausedAt, 1)
  await page.close()

  const reopened = await context.newPage()
  await reopened.goto(watch)
  // The decoder can present a frame at zero before the resume seek takes effect.
  let resumed = 0
  await expect.poll(async () => {
    resumed = (await presentedFrame(reopened)).time
    return resumed
  }, { timeout: 3_000 }).toBeGreaterThan(pausedAt - 0.5)
  expect(resumed).toBeLessThan(pausedAt + 2)
  expect((await presentedFrame(reopened)).time).toBeGreaterThan(resumed)
})

test('resumes where it stopped after leaving the player and going straight back in', async ({ context, page }) => {
  const jellyfin = await mockJellyfin(context)
  await page.goto(watch)
  await presentedFrame(page)
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await presentedFrame(page)).time).toBeGreaterThan(8)

  // Move inside the app, as its links do, so the query cache survives.
  const go = (path: string) => page.evaluate(to => {
    history.pushState({}, '', to)
    dispatchEvent(new PopStateEvent('popstate'))
  }, path)
  await go('/settings')
  await expect(page.locator('video')).toHaveCount(0)
  await expect.poll(jellyfin.position).toBeGreaterThan(8)
  const stoppedAt = jellyfin.position()

  await go(watch)
  await expect.poll(async () => (await presentedFrame(page)).time, { timeout: 5_000 })
    .toBeGreaterThan(stoppedAt - 0.5)
})

test('continues HLS playback after a media segment request loses its connection', async ({ context, page }) => {
  const jellyfin = await mockJellyfin(context, true)
  await page.goto(watch)
  const first = await presentedFrame(page)
  expect(first.time).toBeLessThan(5)
  await expect.poll(jellyfin.failedSegments).toBeGreaterThan(0)

  jellyfin.restoreNetwork()
  await expect.poll(async () => (await presentedFrame(page)).time, { timeout: 15_000 }).toBeGreaterThan(5)
})


test('retries once at 8 Mbps when Auto gets no playable source after a failed probe', async ({ context, page }) => {
  const jellyfin = await mockJellyfin(context, false, true)
  await page.goto(watch)
  const first = await presentedFrame(page)
  expect((await presentedFrame(page)).time).toBeGreaterThan(first.time)
  expect(jellyfin.requestedCaps).toEqual([120_000_000, 8_000_000])
})

test('plays on an iPhone, which has no fullscreen for the page', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })
  await mockJellyfin(context)
  await context.addInitScript(() => {
    Reflect.deleteProperty(Element.prototype, 'requestFullscreen')
    Object.assign(window, { nativePlayerOpened: 0 })
    Object.assign(HTMLVideoElement.prototype, {
      webkitEnterFullscreen() { (window as unknown as { nativePlayerOpened: number }).nativePlayerOpened += 1 },
    })
  })
  const page = await context.newPage()
  await page.goto(watch)
  const opened = () => page.evaluate(() => (window as unknown as { nativePlayerOpened: number }).nativePlayerOpened)

  const first = await presentedFrame(page)
  expect((await presentedFrame(page)).time).toBeGreaterThan(first.time)
  await expect(page.getByText('This screen hit a problem')).toHaveCount(0)
  expect(await opened()).toBe(0)

  await page.keyboard.press('f')
  expect(await opened()).toBe(1)
  await page.getByRole('button', { name: 'Fullscreen', exact: true }).tap()
  expect(await opened()).toBe(2)
  await context.close()
})
