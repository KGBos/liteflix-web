import { expect, test, type BrowserContext, type Page } from '@playwright/test'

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

/**
 * An HDR film the server can copy, which it offers with a converted variant
 * beside it. `copyCodec` is what the copied one claims to need.
 */
async function mockHdr(context: BrowserContext, hasCopy: boolean, copyCodec: string) {
  await mockLibrary(context, hasCopy)
  const opened: string[] = []
  await context.route(origin + '/jellyfin/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname.slice('/jellyfin'.length)
    if (path === '/Items/uhd/PlaybackInfo') {
      return route.fulfill({ json: { PlaySessionId: 'playback', MediaSources: [{
        ...film('uhd', 3840, 1600).MediaSources[0], SupportsTranscoding: true, TranscodingSubProtocol: 'hls',
        TranscodingUrl: '/Videos/uhd/master.m3u8?TranscodeReasons=ContainerNotSupported,AudioCodecNotSupported',
      }] } })
    }
    if (path === '/Videos/uhd/master.m3u8') {
      const variant = (range: string, codec: string, query: string) =>
        `#EXT-X-STREAM-INF:BANDWIDTH=800000,VIDEO-RANGE=${range},CODECS="${codec}",RESOLUTION=3840x1600\nmain.m3u8?${query}\n`
      return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n' +
        variant('PQ', copyCodec, 'copied') + variant('SDR', 'avc1.42E01E', 'AllowVideoStreamCopy=false') })
    }
    if (path === '/Videos/uhd/main.m3u8') {
      opened.push(url.search)
      return route.fulfill({ path: 'tests/browser/media/stream.m3u8', contentType: 'application/vnd.apple.mpegurl' })
    }
    const segment = /^\/Videos\/uhd\/(segment[0-2]\.ts)$/.exec(path)?.[1]
    if (segment) return route.fulfill({ path: 'tests/browser/media/' + segment, contentType: 'video/mp2t' })
    return route.fallback()
  })
  return opened
}

test('plays the original 4K picture, not the conversion offered beside it', async ({ context, page }) => {
  const opened = await mockHdr(context, true, 'avc1.640033')
  await page.goto('/watch/uhd')
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0)
  await expect(page).toHaveURL(/\/watch\/uhd$/)
  expect(new Set(opened)).toEqual(new Set(['?copied']))
})

test('plays the smaller copy when the browser can only use the conversion', async ({ context, page }) => {
  const opened = await mockHdr(context, true, 'hvc1.unplayable')
  await page.goto('/watch/uhd')
  await expect(page).toHaveURL(/\/watch\/hd$/)
  await expect(page.getByText('Playing a smaller copy.')).toBeVisible()
  expect(opened).toEqual([])
})

test('warns, then converts if told to, when the conversion is all there is', async ({ context, page }) => {
  const opened = await mockHdr(context, false, 'hvc1.unplayable')
  await page.goto('/watch/uhd')
  await expect(page.getByRole('alertdialog')).toContainText('This title is only here in 4K')
  expect(opened).toEqual([])

  await page.getByRole('button', { name: 'Play anyway' }).click()
  await expect.poll(() => opened).toContain('?AllowVideoStreamCopy=false')
})

test('does not call a title 4K-only when the search for a copy failed', async ({ context, page }) => {
  await mockLibrary(context, true)
  await context.route(url => url.pathname === '/jellyfin/Items' && url.searchParams.has('searchTerm'), route => route.abort())
  await page.goto('/watch/uhd')
  await expect(page.getByRole('alertdialog')).toContainText('could not check for a smaller copy')
})

const subtitle = (Index: number, Language: string, DisplayTitle: string) =>
  ({ Type: 'Subtitle', Codec: 'webvtt', Index, Language, DisplayTitle, IsTextSubtitleStream: true })
const english = subtitle(2, 'eng', 'English')

/** Both copies play, until a lower quality is chosen for the 4K one. */
async function mockSubtitles(context: BrowserContext, tracks: Record<string, object[]>) {
  await mockLibrary(context, true, { position: 0, playsAbove: 50_000_000 })
  await context.route(/\/PlaybackInfo/, async route => {
    const id = /Items\/(uhd|hd)/.exec(route.request().url())![1]
    const [width, height] = id === 'hd' ? [1920, 800] : [3840, 1600]
    const plays = id === 'hd' || route.request().postDataJSON().MaxStreamingBitrate > 50_000_000
    return route.fulfill({ json: { PlaySessionId: 'playback', MediaSources: [{
      Id: id, Container: 'webm', SupportsDirectPlay: plays, SupportsTranscoding: true,
      TranscodingUrl: '/Videos/uhd/stream.webm?TranscodeReasons=ContainerBitrateExceedsLimit',
      MediaStreams: [video(width, height), ...tracks[id]],
    }] } })
  })
  await context.route(url => url.pathname === '/jellyfin/Items', route => route.fulfill({ json: { Items: [{
    ...film('hd', 1920, 800), MediaSources: [{ Id: 'hd', MediaStreams: [video(1920, 800), ...tracks.hd] }],
  }] } }))
}

const showing = (page: Page) => page.locator('video').evaluate((v: HTMLVideoElement) =>
  Array.from(v.textTracks).some(track => track.mode === 'showing'))

async function switchCopy(page: Page) {
  await page.mouse.move(200, 200)
  await page.getByRole('button', { name: 'Playback settings' }).click()
  await page.getByRole('button', { name: '1080p — 8 Mbps' }).click()
  await expect(page).toHaveURL(/\/watch\/hd/)
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0)
}

test('keeps subtitles off through a copy switch', async ({ context, page }) => {
  await mockSubtitles(context, { uhd: [english], hd: [english] })
  await page.goto('/watch/uhd?subtitle=2')
  await expect.poll(() => showing(page)).toBe(true)
  await page.keyboard.press('c')
  await expect.poll(() => showing(page)).toBe(false)

  await switchCopy(page)
  expect(await showing(page)).toBe(false)
})

test('shows subtitles after a copy switch when only the new copy has them', async ({ context, page }) => {
  await mockSubtitles(context, { uhd: [subtitle(2, 'fre', 'French')], hd: [english] })
  await context.addInitScript(() => {
    const settings = JSON.parse(localStorage.getItem('liteflix.settings') ?? '{}')
    localStorage.setItem('liteflix.settings', JSON.stringify({ ...settings, subtitleLanguage: 'eng' }))
  })
  await page.goto('/watch/uhd')
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0)
  expect(await showing(page)).toBe(false)

  await switchCopy(page)
  await expect.poll(() => showing(page)).toBe(true)
})

test('uses the language remembered for the film after a copy switch', async ({ context, page }) => {
  await mockSubtitles(context, { uhd: [subtitle(2, 'fre', 'French')], hd: [english] })
  await context.addInitScript(() => {
    const settings = JSON.parse(localStorage.getItem('liteflix.settings') ?? '{}')
    localStorage.setItem('liteflix.settings', JSON.stringify({ ...settings, subtitleLanguage: 'spa' }))
    localStorage.setItem('liteflix.subtitleChoice', JSON.stringify({
      uhd: { choice: { kind: 'language', language: 'eng' }, at: 1 },
    }))
  })
  await page.goto('/watch/uhd')
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0)

  await switchCopy(page)
  await expect.poll(() => showing(page)).toBe(true)
})

/** Auto, on a line the speed test calls slow. Records every ceiling asked for. */
async function mockSlowLine(context: BrowserContext) {
  await mockLibrary(context, true, { position: 0, playsAbove: 50_000_000 })
  await context.addInitScript(() => localStorage.setItem('liteflix.settings', JSON.stringify({ maxBitrate: 0 })))
  await context.route(/\/Playback\/BitrateTest/, async route => {
    await new Promise(resolve => setTimeout(resolve, 700))
    return route.fulfill({ body: Buffer.alloc(500_000) })
  })
  const caps: string[] = []
  context.on('request', request => {
    const id = /Items\/(uhd|hd)\/PlaybackInfo/.exec(request.url())?.[1]
    if (id) caps.push(id + ' ' + request.postDataJSON().MaxStreamingBitrate)
  })
  return caps
}

test('plays a 1080p original on a slow line, and keeps it when it buffers', async ({ context, page }) => {
  const caps = await mockSlowLine(context)
  await page.goto('/watch/hd')
  const time = () => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect.poll(time).toBeGreaterThan(0)

  await page.locator('video').evaluate((v: HTMLVideoElement) => {
    for (let i = 0; i < 4; i++) {
      v.dispatchEvent(new Event('waiting'))
      v.dispatchEvent(new Event('playing'))
    }
  })
  const before = await time()
  await expect.poll(time).toBeGreaterThan(before + 1)
  await expect(page.getByText('Lowered quality')).toHaveCount(0)
  expect(caps).toEqual(['hd 120000000'])
})

test('plays the 1080p copy of a 4K film on a slow line', async ({ context, page }) => {
  const caps = await mockSlowLine(context)
  await page.goto('/watch/uhd')
  await expect(page).toHaveURL(/\/watch\/hd$/)
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0)
  expect(caps.at(-1)).toBe('hd 120000000')
})
