import { expect, test, type Page } from '@playwright/test'

async function open(page: Page, links: Record<string, string>) {
  await page.route('**/__liteflix/config', route => route.fulfill({ json: { jellyseerrConfigured: false, ...links } }))
  await page.route('**/jf/**', route => route.fulfill({ status: 404 }))
  await page.route('**/Users/AuthenticateByName', route => route.fulfill({
    json: { AccessToken: 'fixture-token', User: { Id: 'viewer', Name: 'Viewer' } },
  }))
  await page.goto('/settings')
}

async function signIn(page: Page) {
  await page.getByLabel('Username').fill('viewer')
  await page.getByLabel('Password', { exact: true }).fill('fixture')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible()
}

test('configured links appear on sign-in and in Settings', async ({ page }) => {
  await open(page, {
    inviteUrl: 'https://join.example/join',
    appServerUrl: 'https://media.example',
    classicUrl: 'https://classic.example/web',
  })
  await expect(page.getByRole('link', { name: 'I have an invite code' })).toHaveAttribute('href', 'https://join.example/join')
  await signIn(page)
  // Once as the server in Account, once in the setup steps.
  await expect(page.getByText('https://media.example', { exact: true })).toHaveCount(2)
  await expect(page.getByRole('link', { name: 'Open Jellyfin' })).toHaveAttribute('href', 'https://classic.example/web')
})

test('links that are not configured stay hidden', async ({ page }) => {
  await open(page, {})
  await expect(page.getByText('Forgot password?')).toBeVisible()
  await expect(page.getByText('I have an invite code')).toHaveCount(0)
  await signIn(page)
  await expect(page.getByText('Watch on your TV or phone')).toHaveCount(0)
  await expect(page.getByText('Open Jellyfin')).toHaveCount(0)
})

test('changing a password checks the new one, reports a wrong current one, then saves', async ({ page }) => {
  await open(page, {})
  await signIn(page)
  const bodies: unknown[] = []
  await page.route('**/Users/Password*', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    // Jellyfin asks an administrator for the current password only when their own ID is named.
    expect(new URL(request.url()).searchParams.get('userId')).toBe('viewer')
    expect(request.headers().authorization).toContain('Token="fixture-token"')
    bodies.push(request.postDataJSON())
    return route.fulfill({ status: bodies.length === 1 ? 403 : 204 })
  })
  await page.getByRole('button', { name: 'Change password' }).click()
  await page.getByLabel('Current password').fill('old-password')
  await page.getByLabel('New password', { exact: true }).fill('new-password')
  await page.getByLabel('New password again').fill('different')
  const save = page.getByRole('button', { name: 'Save password' })
  await save.click()
  await expect(page.getByRole('alert')).toHaveText('The new passwords do not match.')
  expect(bodies).toHaveLength(0)
  await page.getByLabel('New password again').fill('new-password')
  await save.click()
  await expect(page.getByRole('alert')).toHaveText('Your current password is not right.')
  await save.click()
  await expect(page.getByText('Password changed.', { exact: false })).toBeVisible()
  expect(bodies[1]).toEqual({ CurrentPw: 'old-password', NewPw: 'new-password', ResetPassword: false })
})
