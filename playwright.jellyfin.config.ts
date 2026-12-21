import { defineConfig } from '@playwright/test'
import browser from './playwright.config'

export default defineConfig({
  ...browser,
  testDir: './tests/jellyfin',
  timeout: 180_000,
  use: { ...browser.use, trace: 'off', actionTimeout: 15_000, navigationTimeout: 15_000 },
})
