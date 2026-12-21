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
      headers: token ? { 'X-Emby-Token': token } : undefined,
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

  await expect.poll(async () => {
    const data = await api('/Items?Recursive=true&IncludeItemTypes=Movie&UserId=' + User.Id, undefined, AccessToken)
    return data.Items.length
  }, { timeout: 60_000 }).toBe(2)

  return async (id: string) => {
    const item = await api('/Items/' + id + '?userId=' + User.Id, undefined, AccessToken)
    return (item.UserData?.PlaybackPositionTicks ?? 0) / ticksPerSecond
  }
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
  const savedPosition = await initialize(request, username, password)

  async function signIn() {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
    await context.route('**/*', route => {
      const origin = new URL(route.request().url()).origin
      return origin === baseURL || origin === server ? route.continue() : route.abort()
    })
    await context.routeWebSocket(url =>
      ![baseURL, server].includes(url.origin.replace(/^ws/, 'http')),
    socket => socket.close())
    const page = await context.newPage()
    await page.goto('/')
    await page.getByLabel('Username').fill(username)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    return page
  }

  const page = await signIn()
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
  const resumed = await frame(reopened)
  expect(resumed).toBeGreaterThan(pausedAt - 0.5)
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
})
