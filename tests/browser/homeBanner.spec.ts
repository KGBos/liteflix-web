import { expect, test } from '@playwright/test'

const origin = 'http://127.0.0.1:4173'
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const titles = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({
  Id: `${prefix}${i}`, Name: `${prefix} ${i}`, Type: 'Movie', BackdropImageTags: [`tag-${prefix}${i}`],
}))

test.use({ viewport: { width: 390, height: 844 } })

test('the banner keeps its first title while the page loads, and fetches one picture first', async ({ context, page }) => {
  await context.addInitScript(server => {
    localStorage.setItem('liteflix.session', JSON.stringify({
      server, userId: 'viewer', userName: 'Test Viewer', token: 'fixture-token',
    }))
  }, origin + '/jellyfin')
  await context.routeWebSocket('**/jellyfin/socket**', () => {})

  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  let releasePicture = () => {}
  const heldPicture = new Promise<void>(resolve => { releasePicture = resolve })
  const pictures = new Set<string>()

  await context.route('**/jellyfin/**', async route => {
    const url = new URL(route.request().url())
    if (/\/Images\/Backdrop$/.test(url.pathname)) {
      // At this screen width the banner asks for 480 and the cards ask for 384.
      if (url.searchParams.get('fillWidth') === '480') pictures.add(url.pathname)
      await heldPicture
      return route.fulfill({ contentType: 'image/png', body: pixel })
    }
    if (url.pathname.endsWith('/UserViews')) {
      return route.fulfill({ json: { Items: [{ Id: 'films', Name: 'Films', CollectionType: 'movies' }] } })
    }
    if (url.pathname.endsWith('/UserItems/Resume')) {
      await held
      return route.fulfill({ json: { Items: titles('Resumed', 8) } })
    }
    if (url.pathname.endsWith('/Items') && url.searchParams.get('isPlayed') === 'true') {
      return route.fulfill({ json: { Items: titles('Watched', 8) } })
    }
    if (url.pathname.endsWith('/Items')) return route.fulfill({ json: { Items: [] } })
    return route.fulfill({ status: 404 })
  })

  await page.clock.install()
  await page.goto('/')
  const heading = page.locator('header h1')
  await expect(heading).toHaveText(/^Watched \d$/)
  const first = await heading.textContent()

  release()
  const resumeRow = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Continue Watching' }) })
  await expect(resumeRow.locator('img[loading="eager"][src*="fillWidth=384"]')).toHaveCount(3)
  await expect(resumeRow.locator('img[loading="lazy"]')).toHaveCount(5)
  await expect(page.locator('header button[aria-label^="Show "]')).toHaveCount(5)
  await expect(heading).toHaveText(first!)
  expect(pictures.size).toBe(1)

  releasePicture()
  await expect.poll(() => pictures.size).toBe(2)
  await expect(heading).toHaveText(first!)

  // Still a carousel: it moves on by itself once the next picture is here.
  await page.waitForLoadState('networkidle')
  await page.clock.runFor(12_500)
  await expect(heading).not.toHaveText(first!)
})
