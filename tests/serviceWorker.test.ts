import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

function worker() {
  const events: Record<string, (event: unknown) => void> = {}
  const put = vi.fn().mockResolvedValue(undefined)
  const remove = vi.fn()
  const fetch = vi.fn()
  const origin = 'https://example.test'
  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    URL, fetch, self: {
      location: { origin }, clients: { claim: vi.fn() },
      addEventListener: (name: string, fn: typeof events[string]) => { events[name] = fn },
    },
    caches: {
      keys: async () => ['other-app', 'liteflix-v0-shell', 'liteflix-v1-assets'],
      delete: remove, open: async () => ({ put }),
    },
  })
  const run = (name: string) => new Promise(resolve => events[name]({
    waitUntil: resolve, respondWith: resolve, request: { method: 'GET', mode: 'navigate', url: origin },
  }))
  return { run, fetch, remove, put }
}

it('only retires old Liteflix caches', async () => {
  const { run, remove } = worker()
  await run('activate')
  expect(remove.mock.calls).toEqual([['liteflix-v0-shell']])
})

it('keeps the working page through HTTP errors and non-HTML responses', async () => {
  const { run, fetch, put } = worker()
  for (const [status, type] of [[200, 'text/html; charset=utf-8'], [503, 'text/html'], [200, 'application/json']] as const) {
    fetch.mockResolvedValueOnce(new Response('page', { status, headers: { 'Content-Type': type } }))
    await run('fetch')
  }
  expect(put).toHaveBeenCalledTimes(1)
  expect(put.mock.calls[0][1].status).toBe(200)
})
