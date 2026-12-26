import { randomBytes } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'

const title = 'Playback Fixture'
const transcodeTitle = 'Transcode Fixture'
const ticksPerSecond = 10_000_000
const server = process.env.VITE_JELLYFIN_SERVER ?? ''

async function initialize(request: APIRequestContext, name: string, password: string) {
  if (!/^http:\/\/(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)[\d.]+:8096$/.test(server)) {
    throw new Error('Run this suite with npm run test:jellyfin on an isolated Linux Docker host.')
  }

  async function api(path: string, data?: unknown, token?: string) {
    const response = await request.fetch(server + path, {
      method: data === undefined ? 'GET' : 'POST',
      data,
      headers: token ? { Authorization: `MediaBrowser Token="${token}"` } : undefined,
      timeout: 5_000,
      maxRedirects: 0,
    })
    expect(response.ok(), path + ' returned ' + response.status()).toBe(true)
    return response.status() === 204 ? undefined : await response.json()
  }

  await expect.poll(async () => {
    const response = await request.get(server + '/Startup/User', { timeout: 5_000 }).catch(() => null)
    return response?.status()
  }, { timeout: 60_000 }).toBe(200)

  await api('/Startup/User', { Name: name, Password: password })
  await api('/Startup/RemoteAccess', { EnableRemoteAccess: false, EnableAutomaticPortMapping: false })
  await api('/Startup/Complete', {})
  // Only fixture setup uses this API login. The browser signs in through LiteFlix.
  const login = await request.post(server + '/Users/AuthenticateByName', {
    data: { Username: name, Pw: password },
    headers: { Authorization: 'MediaBrowser Client="CI", Device="Fixture setup", DeviceId="setup", Version="1.0"' },
    timeout: 5_000,
    maxRedirects: 0,
  })
  expect(login.ok(), 'fixture setup sign-in returned ' + login.status()).toBe(true)
  const { AccessToken, User } = await login.json()
  const configuration = await api('/System/Configuration', undefined, AccessToken)
  // The generated clip is shorter than Jellyfin's default five-minute resume minimum.
  await api('/System/Configuration', { ...configuration, MinResumeDurationSeconds: 0 }, AccessToken)
  await api('/Library/VirtualFolders?name=Fixture%20Movies&collectionType=movies&paths=%2Fmovies&refreshLibrary=true', {}, AccessToken)

  const movieIds = new Map<string, string>()
  await expect.poll(async () => {
    const data = await api('/Items?Recursive=true&IncludeItemTypes=Movie&UserId=' + User.Id, undefined, AccessToken)
    for (const movie of data.Items) movieIds.set(movie.Name, movie.Id)
    const tasks = await api('/ScheduledTasks', undefined, AccessToken)
    const scan = tasks.find((task: { Key: string }) => task.Key === 'RefreshLibrary')
    // A movie is listed before the scan has read its length, and until then
    // Jellyfin saves every position in it as 0.
    if (scan?.State !== 'Idle') return 0
    // Jellyfin 12 scans on first start and can drop a scan asked for meanwhile, so ask again once idle.
    if (movieIds.size === 0) await api('/ScheduledTasks/Running/' + scan.Id, {}, AccessToken)
    return data.Items.filter((movie: { RunTimeTicks?: number }) => movie.RunTimeTicks).length
  }, { timeout: 60_000, intervals: [2_000] }).toBe(9)

  async function savedPosition(id: string) {
    const item = await api('/Items/' + id + '?userId=' + User.Id, undefined, AccessToken)
    return (item.UserData?.PlaybackPositionTicks ?? 0) / ticksPerSecond
  }
  return { movieIds, savedPosition }
}

async function frame(page: Page) {
  return page.locator('video').evaluate((video: HTMLVideoElement) => new Promise<number>(resolve => {
    video.requestVideoFrameCallback((_, frame) => resolve(frame.mediaTime))
  }))
}

async function playMovie(page: Page, name: string) {
  await page.getByRole('button', { name: new RegExp('^' + name + '(?:,|$)') }).first().click()
  await page.waitForURL('**/item/*')
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await page.waitForURL('**/watch/*')
}

test('real Jellyfin signs in, browses, plays, resumes and transcodes in Chromium', async ({ browser, request, baseURL }) => {
  const username = 'browser-' + randomBytes(6).toString('hex')
  const password = randomBytes(24).toString('base64url')
  const { movieIds, savedPosition } = await initialize(request, username, password)

  const liveUpdates = new Set<Page>()
  async function signIn(scenario?: { probe: number | 'fail'; cap?: number; rejectOriginal?: boolean }) {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
    await context.route('**/*', route => {
      const origin = new URL(route.request().url()).origin
      return origin === baseURL || origin === server ? route.continue() : route.abort()
    })
    await context.routeWebSocket(url =>
      ![baseURL, server].includes(url.origin.replace(/^ws/, 'http')),
    socket => socket.close())
    if (scenario) {
      await context.addInitScript(cap => {
        localStorage.setItem('liteflix.settings', JSON.stringify({ maxBitrate: cap }))
        document.addEventListener('waiting', event => {
          if (event.target instanceof HTMLVideoElement && event.target.currentTime > 0) {
            const data = event.target.dataset
            data.stalls = String(Number(data.stalls ?? 0) + 1)
          }
        }, true)
      }, scenario.cap ?? 0)
      await context.route(url => url.origin === server && url.pathname === '/Playback/BitrateTest', async route => {
        const delay = scenario.probe
        if (delay === 'fail') return route.abort()
        await new Promise(resolve => setTimeout(resolve, delay))
        return route.continue()
      })
      if (scenario.rejectOriginal) {
        await context.route(url => url.origin === server && /\/stream\.mp4$/i.test(url.pathname) &&
          url.searchParams.get('static') === 'true', route => route.abort())
      }
    }
    const page = await context.newPage()
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname === '/socket') socket.on('framereceived', () => liveUpdates.add(page))
    })
    await page.goto('/')
    await page.getByLabel('Username').fill(username)
    await page.getByLabel('Password', { exact: true }).fill(password)
    const [answer] = await Promise.all([
      page.waitForResponse(response => /\/Users\/AuthenticateByName$/i.test(new URL(response.url()).pathname)),
      page.getByRole('button', { name: 'Sign in', exact: true }).click(),
    ])
    expect(answer.status(), 'browser sign-in').toBe(200)
    await page.waitForFunction(() => Boolean(localStorage.getItem('liteflix.session')))
    return page
  }

  const page = await signIn()
  // The base revision predates Jellyfin 12's token spelling, so only the candidate has to connect.
  if (!process.env.LITEFLIX_COMPARE_BASELINE) await expect.poll(() => liveUpdates.has(page)).toBe(true)
  await playMovie(page, title)
  const id = new URL(page.url()).pathname.split('/').at(-1)!
  const first = await frame(page)
  expect(await frame(page)).toBeGreaterThan(first)

  const video = page.locator('video')
  await page.keyboard.press('c')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    Array.from(element.textTracks).some(track =>
      track.mode === 'showing' &&
      (track.activeCues?.[0] as VTTCue | undefined)?.text === 'Disposable Jellyfin subtitle',
    ),
  )).toBe(true)

  const beforeSeek = await frame(page)
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => frame(page)).toBeGreaterThan(beforeSeek + 8)
  await page.keyboard.press('k')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true)
  const pausedAt = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
  await expect.poll(() => savedPosition(id)).toBeCloseTo(pausedAt, 1)
  await page.context().close()

  const reopened = await signIn()
  await reopened.getByRole('button', { name: 'Resume ' + title, exact: true }).click()
  await reopened.waitForURL('**/watch/' + id)
  // Chromium can present the initial decoded frame before the resume seek takes effect.
  let resumed = 0
  await expect.poll(async () => {
    resumed = await frame(reopened)
    return resumed
  }, { timeout: 3_000 }).toBeGreaterThan(pausedAt - 0.5)
  expect(resumed).toBeLessThan(pausedAt + 2)
  expect(await frame(reopened)).toBeGreaterThan(resumed)

  await reopened.goto('/')
  await Promise.all([
    reopened.waitForResponse(response => {
      const url = new URL(response.url())
      return url.origin === server && /^\/videos\/[^/]+\/master\.m3u8$/i.test(url.pathname) && response.ok()
    }, { timeout: 20_000 }),
    playMovie(reopened, transcodeTitle),
  ])
  const encoded = await frame(reopened)
  expect(await frame(reopened)).toBeGreaterThan(encoded)
  await reopened.context().close()

  // Both the candidate and its base must pass the same playback contract, but
  // the base may still convert a 1080p film for a slow connection.
  const baseline = Boolean(process.env.LITEFLIX_COMPARE_BASELINE)
  const scenarios = [
    { name: 'Fast', probe: 0, direct: true },
    { name: 'Failed', probe: 'fail' as const, direct: true },
    { name: 'Slow', probe: 950, direct: true },
    { name: 'Manual', probe: 'fail' as const, cap: 4_000_000, direct: false },
    { name: 'Recovery', probe: 'fail' as const, rejectOriginal: true, direct: false },
    { name: 'Remux', probe: 0, direct: false },
    { name: 'Audio', probe: 0, direct: false },
  ]
  for (const scenario of scenarios) {
    await test.step(scenario.name, async () => {
      const movieId = movieIds.get('DP ' + scenario.name)
      expect(movieId, scenario.name + ' movie').toBeTruthy()
      const candidate = await signIn(scenario)
      const caps: number[] = []
      let hls = false
      let originalRequests = 0
      let successfulOriginal = false
      candidate.on('response', response => {
        const url = new URL(response.url())
        if (url.origin === server && response.ok() && url.searchParams.get('static') === 'true') {
          successfulOriginal = true
        }
      })
      candidate.on('request', request => {
        const url = new URL(request.url())
        if (url.origin !== server) return
        // Only one item plays in this fresh context. Playlist URLs may use a media-source ID.
        if (/\.m3u8$/i.test(url.pathname)) hls = true
        if (/\/PlaybackInfo$/i.test(url.pathname) && url.pathname.toLowerCase().includes(movieId!.toLowerCase())) {
          caps.push(request.postDataJSON().MaxStreamingBitrate)
        }
        if (url.searchParams.get('static') === 'true') originalRequests += 1
      })
      try {
        const started = performance.now()
        await candidate.goto('/watch/' + movieId, { waitUntil: 'commit' })
        const first = await frame(candidate)
        const startupMs = Math.round(performance.now() - started)
        await expect.poll(() => frame(candidate)).toBeGreaterThan(first + 1)
        const stalls = Number(await candidate.locator('video').getAttribute('data-stalls') ?? 0)
        console.log('Jellyfin comparison ' + JSON.stringify({
          scenario: scenario.name, direct: successfulOriginal, hls, caps, originalRequests, startupMs, stalls,
        }))
        if (scenario.name === 'Slow' && baseline) return
        expect(successfulOriginal).toBe(scenario.direct)
        if (scenario.direct) expect(hls).toBe(false)
        if (scenario.cap) expect(caps).toEqual([scenario.cap])
        if (scenario.name === 'Slow') expect(caps).toEqual([120_000_000])
        if (scenario.name === 'Failed' || scenario.name === 'Recovery') {
          expect(caps).toEqual(scenario.name === 'Recovery' ? [120_000_000, 8_000_000] : [120_000_000])
        }
        if (scenario.rejectOriginal) expect(originalRequests).toBeGreaterThan(0)
      } finally {
        await candidate.context().close()
      }
    })
  }
})
