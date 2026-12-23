import { expect, test, type BrowserContext } from '@playwright/test'

const origin = 'http://127.0.0.1:4173'

const video = (width: number, height: number) => ({ Type: 'Video', Index: 0, Codec: 'h264', Width: width, Height: height })
const film = (id: string, width: number, height: number, position = 0) => ({
  Id: id, Name: 'Synthetic Movie', Type: 'Movie', RunTimeTicks: 450_000_000,
  ProviderIds: { Tmdb: '1' },
  UserData: { PlaybackPositionTicks: position },
  MediaSources: [{ Id: id, MediaStreams: [video(width, height)] }],
})

/** A library with a 4K film the server would convert, and maybe its 1080p copy. */
async function mockLibrary(context: BrowserContext, hasCopy: boolean, { position = 200_000_000, playsAbove = Infinity } = {}) {
  const played: string[] = []
  const films = [film('uhd', 3840, 1600, position), ...(hasCopy ? [film('hd', 1920, 800)] : [])]
  await context.addInitScript(server => {
    localStorage.setItem('liteflix.session', JSON.stringify({
      server, userId: 'viewer', userName: 'Test Viewer', token: 'fixture-token',
    }))
    localStorage.setItem('liteflix.settings', JSON.stringify({ maxBitrate: 120_000_000 }))
  }, origin + '/jellyfin')
  await context.routeWebSocket('**/*', () => {})
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/jellyfin/')) return route.continue()
    const path = url.pathname.slice('/jellyfin'.length)

    if (path === '/Items') return route.fulfill({ json: { Items: films, TotalRecordCount: films.length } })
    const id = /^\/(?:Items|Videos)\/(uhd|hd)/.exec(path)?.[1]
    const item = films.find(f => f.Id === id)
    if (!item) return route.fulfill({ json: {} })
    if (path === `/Items/${id}`) return route.fulfill({ json: item })
    if (path.endsWith('/PlaybackInfo')) {
      const [source] = item.MediaSources
      const ceiling = route.request().postDataJSON()?.MaxStreamingBitrate ?? 0
      return route.fulfill({ json: { PlaySessionId: 'playback', MediaSources: [id === 'hd' || ceiling > playsAbove
        ? { ...source, Container: 'webm', SupportsDirectPlay: true }
        : {
          ...source, SupportsTranscoding: true, TranscodingSubProtocol: 'http',
          TranscodingUrl: '/Videos/uhd/stream.webm?TranscodeReasons=ContainerNotSupported,VideoCodecNotSupported',
        }] } })
    }
    if (path.endsWith('/stream.webm')) {
      played.push(item.Id)
      // Vite serves the checked-in file and handles the browser's byte ranges.
      const response = await route.fetch({ url: origin + '/tests/browser/media/playback.webm' })
      return route.fulfill({ response })
    }
    return route.fulfill({ json: {} })
  })
  return played
}

test('plays the 1080p copy of a 4K film the server would have to convert', async ({ context, page }) => {
  const played = await mockLibrary(context, true)
  await page.goto('/watch/uhd')
  await expect(page.getByText('Playing a smaller copy.')).toBeVisible()
  await expect(page).toHaveURL(/\/watch\/hd$/)
  // From where the 4K copy was left, not the start.
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(19)
  expect(new Set(played)).toEqual(new Set(['hd']))
})

test('keeps the place when a lower quality is chosen mid-film', async ({ context, page }) => {
  // Neither copy watched before, so only the player knows where the viewer is.
  await mockLibrary(context, true, { position: 0, playsAbove: 50_000_000 })
  await page.goto('/watch/uhd')
  const time = () => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect.poll(time).toBeGreaterThan(0)
  await page.locator('video').evaluate((v: HTMLVideoElement) => { v.currentTime = 25 })
  await expect.poll(time).toBeGreaterThan(25)

  await page.mouse.move(200, 200)
  await page.getByRole('button', { name: 'Playback settings' }).click()
  await page.getByRole('button', { name: '1080p — 8 Mbps' }).click()
  await expect(page).toHaveURL(/\/watch\/hd$/)
  await expect.poll(time).toBeGreaterThan(24)
})

test('warns before converting a film that is only there in 4K', async ({ context, page }) => {
  const played = await mockLibrary(context, false)
  await page.goto('/watch/uhd')
  await expect(page.getByRole('alertdialog')).toContainText('This will probably buffer here')
  expect(played).toEqual([])

  await page.getByRole('button', { name: 'Play anyway' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect.poll(() => played.length).toBeGreaterThan(0)
})
