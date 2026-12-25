import { expect, test } from '@playwright/test'

test('private login offers recovery and never reveals the brand on failure', async ({ page }) => {
  await page.route('**/Users/AuthenticateByName', route => route.fulfill({ status: 401 }))
  await page.goto('/')
  await expect(page).toHaveTitle('Sign in')
  // Previous releases cached the unversioned gradient for a year.
  await expect(page.locator('.lf-mark')).toHaveCSS('background-image', /liteflix-logo\.svg\?v=royal/)
  await page.getByText('Forgot password?').click()
  await expect(page.getByText(/Reply privately/)).toBeVisible()
  await page.getByText('Back to sign in').click()
  await page.getByLabel('Username').fill('viewer')
  await page.getByLabel('Password', { exact: true }).fill('invalid')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).not.toBeEmpty()
  await expect(page.locator('.lf-reveal')).toHaveCount(0)
})

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test('successful login with motion set to ' + reducedMotion, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await page.route('**/jf/**', route => route.fulfill({ status: 404 }))
    await page.route('**/Users/AuthenticateByName', route => route.fulfill({
      json: { AccessToken: 'fixture-token', User: { Id: 'viewer', Name: 'Viewer' } },
    }))
    await page.goto('/no/such/page')
    await page.getByLabel('Username').fill('viewer')
    await page.getByLabel('Password', { exact: true }).fill('fixture')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByText('This scene got cut')).toBeVisible()
    const reveal = page.locator('.lf-reveal')
    if (reducedMotion === 'no-preference') await expect(reveal).toBeVisible()
    await expect(reveal).toHaveCount(0)
  })
}
