import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

function worker() {
  const events: Record<string, (event: unknown) => void> = {}
  const saved = new Map<string, Response>()
  const put = vi.fn(async (name: string, response: Response) => { saved.set(name, response) })
  const remove = vi.fn(async (name: string) => saved.delete(name))
  const fetch = vi.fn()
  const origin = 'https://example.test'
  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    URL, Response, fetch,
    Request: class extends Request {
      constructor(path: string, init: RequestInit) { super(new URL(path, origin), init) }
    },
    self: {
      skipWaiting: vi.fn(),
      location: { origin }, clients: { claim: vi.fn() },
      addEventListener: (name: string, fn: typeof events[string]) => { events[name] = fn },
    },
    caches: {
      keys: async () => ['other-app', 'liteflix-v0-shell', 'liteflix-v1-assets', ...saved.keys()],
      delete: remove, match: async () => new Response('unrelated'),
      open: async (name: string) => ({
        put: (_key: string, response: Response) => put(name, response),
        match: async () => saved.get(name),
      }),
    },
  })
  const run = (name: string, path = '/') => {
    let pending: Promise<Response> | undefined
    const capture = (promise: Promise<Response>) => { pending = promise }
    events[name]({
      waitUntil: capture, respondWith: capture, request: { method: 'GET', mode: 'navigate', url: origin + path },
    })
    return pending
  }
  return { run, fetch, remove, put, saved }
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

it('leaves proxy routes alone and falls back only to the saved Liteflix page', async () => {
  const { run, fetch, put } = worker()
  fetch.mockResolvedValueOnce(new Response('Liteflix', { headers: { 'content-type': 'text/html' } }))
  await run('fetch', '/home')
  for (const path of ['/jf', '/jf/web/index.html', '/jellyseerr/', '/__liteflix/config']) {
    expect(run('fetch', path)).toBeUndefined()
  }
  expect(put).toHaveBeenCalledTimes(1)
  fetch.mockRejectedValueOnce(new Error('offline'))
  const offline = await run('fetch')
  expect(await offline?.text()).toBe('Liteflix')
})

it('discards a previously cached proxy page even when the upgrade starts offline', async () => {
  const { run, fetch, saved, remove } = worker()
  saved.set('liteflix-v1-shell', new Response('Jellyfin'))
  fetch.mockRejectedValue(new Error('offline'))
  await run('install')
  expect(fetch).toHaveBeenCalledTimes(1)
  await run('activate')
  expect((await run('fetch'))?.type).toBe('error')
  expect(remove).toHaveBeenCalledWith('liteflix-v1-shell')
  expect(remove).not.toHaveBeenCalledWith('liteflix-v1-assets')

  fetch.mockResolvedValueOnce(new Response('Liteflix', { headers: { 'content-type': 'text/html' } }))
  await run('fetch')
  expect(await (await run('fetch'))?.text()).toBe('Liteflix')
})
