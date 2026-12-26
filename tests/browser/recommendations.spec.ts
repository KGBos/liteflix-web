import { execFileSync } from 'node:child_process'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

const origin = 'http://127.0.0.1:4173'
const [movie, series, space, restricted] = [1, 2, 3, 4].map((n) => n.toString(16).padStart(32, '0'))
const fixture = [
  { Id: movie, Name: 'Moon Rescue', Type: 'Movie', Overview: 'A crew repairs a lunar spacecraft', Genres: ['Sci-Fi'] },
  { Id: series, Name: 'Cake Contest', Type: 'Series', Overview: 'Bakers compete https://fixture.invalid', Path: '/media/fake.mkv', Genres: ['Cooking'] },
  { Id: space, Name: 'Orbit Repair', Type: 'Movie', Overview: 'A crew repairs an orbital probe', Genres: ['Sci-Fi'] },
]
function syntheticIndex(exported: object) {
  const result = execFileSync('python3', ['-B', '-c', `
import json, sys, time
from worker import DIMENSIONS, build
def embed(texts):
    def vector(text):
        first = text.splitlines()[0]
        return {"Moon Rescue": [0.8, 0.6], "Cake Contest": [0, 1], "Orbit Repair": [1, 0]}[first] + [0] * (DIMENSIONS - 2)
    return [vector(text) for text in texts]
index, _, _ = build(json.load(sys.stdin), None, "test-model", embed, time.time_ns() // 1_000_000)
print(json.dumps(index))
`], { cwd: 'recommendations', input: JSON.stringify(exported), encoding: 'utf8' })
  const index = JSON.parse(result)
  index.neighbours[restricted] = []
  index.neighbours[movie].unshift([restricted, 1000])
  index.neighbours[series].unshift([restricted, 1000])
  return index
}

async function fixtureServer(context: BrowserContext, userId: string) {
  const requests: string[] = []
  const forbidden: string[] = []
  await context.addInitScript(({ server, userId }) => {
    localStorage.setItem('liteflix.session', JSON.stringify({ server, userId, userName: userId, token: 'fixture' }))
  }, { server: origin + '/jellyfin', userId })
  await context.routeWebSocket('**/*', () => {})
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const name = url.pathname
    if (url.origin !== origin || /\/Videos\/|\/Audio\/|PlaybackInfo|BitrateTest|\/Images\/|\.mkv\b/i.test(name)) {
      forbidden.push(name)
      return route.abort()
    }
    if (!name.startsWith('/jellyfin/')) return route.continue()
    const path = name.slice('/jellyfin'.length)
    // The clock is checked on a timer, whatever the page is doing.
    if (path !== '/GetUtcTime') requests.push(request.method() + ' ' + path + url.search)
    if (path === '/UserViews') return route.fulfill({ json: { Items: [
      { Id: movie, Name: 'Movies', CollectionType: 'movies' },
      { Id: series, Name: 'TV', CollectionType: 'tvshows' },
    ] } })
    if (path === '/Users/Me') return route.fulfill({ json: { Id: userId, Policy: {} } })
    if (path === '/Items') {
      const seeded = url.searchParams.get('isPlayed') === 'true' || url.searchParams.get('isFavorite') === 'true'
      return route.fulfill({ json: { Items: seeded ? [fixture[userId === 'viewer-a' ? 0 : 1]] : fixture } })
    }
    if (path === '/Items/Latest') return route.fulfill({ json: [] })
    const item = fixture.find(({ Id }) => path === '/Items/' + Id)
    if (item) return route.fulfill({ json: item })
    if (path === '/Items/' + space + '/Similar') return route.fulfill({ json: { Items: [fixture[1], fixture[0]] } })
    return route.fulfill({ json: { Items: [] } })
  })
  return { requests, forbidden }
}

async function exportFromSettings(page: Page) {
  await page.getByRole('button', { name: 'Account menu' }).first().click()
  await page.getByRole('menuitem', { name: 'Settings' }).first().click()
  const downloaded = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export cached titles' }).click()
  const file = await downloaded
  const stream = await file.createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString())
}

async function importIndex(page: Page, packet: object) {
  await page.getByLabel('Import recommendation index').setInputFiles({
    name: 'index.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(packet)),
  })
}

function shelf(page: Page, label: string) {
  return page.locator('section').filter({ has: page.getByRole('heading', { name: label, exact: true }) })
}

test('offline recommendations reuse permitted metadata with no additional browse or hover requests', async ({ browser }) => {
  test.setTimeout(60_000)
  for (const userId of ['viewer-a', 'viewer-b']) {
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      const { requests, forbidden } = await fixtureServer(context, userId)
      await page.goto('/')
      await expect(shelf(page, 'Top Rated')).toContainText('Orbit Repair')
      await expect(shelf(page, 'For You')).toHaveCount(0)
      const exported = await exportFromSettings(page)
      expect(exported.items).toHaveLength(3)
      expect(JSON.stringify(exported)).not.toMatch(/fixture\.invalid|fake\.mkv/)
      expect(exported.items.map((item: object) => Object.keys(item).sort())).toEqual(
        Array.from({ length: 3 }, () => ['genres', 'id', 'overview', 'title']),
      )
      const packet = syntheticIndex(exported)
      await importIndex(page, { ...packet, scope: 'e'.repeat(32) })
      await expect(page.getByRole('status').filter({ hasText: /recommendation|index|file/i })).toContainText('does not match')
      await importIndex(page, { ...packet, createdAt: Date.now() - 8 * 86_400_000 })
      await expect(page.getByRole('status').filter({ hasText: /recommendation|index|file/i })).toContainText('invalid, expired')
      const offStart = requests.length
      await page.goto('/item/' + space)
      await expect(shelf(page, 'More Like This')).toContainText('Cake Contest')
      await page.waitForLoadState('networkidle')
      const offDetails = requests.slice(offStart).sort()
      await page.goto('/')
      await expect(shelf(page, 'Top Rated')).toContainText('Orbit Repair')
      await page.waitForLoadState('networkidle')
      const offHomeStart = requests.length
      await page.reload()
      await expect(shelf(page, 'Top Rated')).toContainText('Orbit Repair')
      await page.waitForLoadState('networkidle')
      const offHome = requests.slice(offHomeStart).sort()

      await page.goto('/settings')
      await importIndex(page, packet)
      await expect(page.getByRole('status').filter({ hasText: /recommendation|index|file/i })).toHaveText('Offline recommendations enabled.')
      const onStart = requests.length
      await page.goto('/item/' + space)
      const similar = shelf(page, 'More Like This')
      await expect(similar.getByText('Moon Rescue').first()).toBeVisible()
      await similar.getByText('Moon Rescue').first().hover()
      await page.waitForLoadState('networkidle')
      expect(requests.slice(onStart).sort()).toEqual(offDetails)
      await page.goto('/')
      const recommended = shelf(page, 'For You')
      const firstTitle = userId === 'viewer-a' ? 'Orbit Repair' : 'Moon Rescue'
      await expect(recommended.getByText(firstTitle).first()).toBeVisible()
      await page.waitForLoadState('networkidle')
      await expect(recommended.getByRole('button', { name: /^(Orbit Repair|Moon Rescue|Cake Contest)$/ }).first())
        .toHaveAccessibleName(firstTitle)
      await expect(recommended.getByRole('button', { name: 'Restricted title' })).toHaveCount(0)
      const onHomeStart = requests.length
      await page.reload()
      await expect(recommended.getByText(firstTitle).first()).toBeVisible()
      await recommended.getByText(firstTitle).first().hover()
      await page.waitForLoadState('networkidle')
      expect(requests.slice(onHomeStart).sort()).toEqual(offHome)
      expect(forbidden).toEqual([])
      expect(requests.some((request) => request.includes(restricted))).toBe(false)
      await recommended.getByRole('button', { name: firstTitle, exact: true }).first().click()
      const selected = fixture.find((item) => item.Name === firstTitle)!
      await expect(page).toHaveURL('/item/' + selected.Id)
      await expect(page.getByRole('heading', { name: firstTitle, exact: true })).toBeVisible()
      expect(forbidden).toEqual([])
      await page.evaluate(() => fetch('/jellyfin/Videos/fake-media/stream.mkv').catch(() => {}))
      expect(forbidden).toEqual(['/jellyfin/Videos/fake-media/stream.mkv'])

      await page.goto('/settings')
      await page.getByRole('button', { name: 'Disable recommendations' }).click()
      await page.goto('/')
      await expect(shelf(page, 'Top Rated')).toContainText('Orbit Repair')
      await expect(recommended).toHaveCount(0)
    } finally {
      await context.close()
    }
  }
})
