import { defineConfig } from '@playwright/test'
import browser from './playwright.config'

export default defineConfig({
  ...browser,
  testDir: './tests/jellyfin',
  timeout: 240_000,
  ...(process.env.LITEFLIX_COMPARE_BASELINE && browser.webServer && !Array.isArray(browser.webServer)
    ? { webServer: { ...browser.webServer, cwd: process.env.LITEFLIX_COMPARE_BASELINE } }
    : {}),
  use: { ...browser.use, trace: 'off', actionTimeout: 15_000, navigationTimeout: 15_000 },
})
