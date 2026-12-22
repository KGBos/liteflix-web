import { expect, test } from '@playwright/test'

const origin = 'http://127.0.0.1:4173'

test('names an address that does not exist, and leads back home', async ({ context, page }) => {
  await context.addInitScript(server => {
    localStorage.setItem('liteflix.session', JSON.stringify({
      server, userId: 'viewer', userName: 'Test Viewer', token: 'fixture-token',
    }))
  }, origin + '/jellyfin')
  await context.routeWebSocket('**/jellyfin/socket**', () => {})
  await context.route('**/jellyfin/**', route => route.fulfill({ status: 404 }))

  await page.goto('/no/such/page')
  await expect(page.getByRole('heading', { name: 'This scene got cut' })).toBeVisible()
  await expect(page.getByText('/no/such/page')).toBeVisible()
  await expect(page).toHaveTitle('Page not found · Liteflix')
  await page.getByRole('link', { name: 'Go home' }).click()
  await expect(page).toHaveURL(origin + '/')

  for (const old of ['/login', '/web/index.html']) {
    await page.goto(old)
    await expect(page).toHaveURL(origin + '/')
  }
})
