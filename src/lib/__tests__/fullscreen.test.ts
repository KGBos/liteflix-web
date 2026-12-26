import { afterEach, expect, it, vi } from 'vitest'
import { enterPageFullscreen, toggleFullscreen } from '../fullscreen'

afterEach(() => vi.unstubAllGlobals())

const throws = () => { throw new TypeError('not here') }

function page(root: object, rest: object = {}) {
  vi.stubGlobal('document', { documentElement: root, fullscreenElement: null, ...rest })
}

it.each([['throws', throws], ['rejects', () => Promise.reject(new Error('no'))]])(
  'survives a browser whose requestFullscreen %s',
  async (_, requestFullscreen) => {
    page({ requestFullscreen })
    await expect(enterPageFullscreen()).resolves.toBeUndefined()
    await expect(toggleFullscreen(null)).resolves.toBeUndefined()
  },
)

it.each([['is missing', undefined], ['throws', throws]])(
  'survives a browser whose exitFullscreen %s',
  async (_, exitFullscreen) => {
    page({}, { fullscreenElement: {}, exitFullscreen })
    await expect(toggleFullscreen(null)).resolves.toBeUndefined()
  },
)

it('opens the native player only from the button, and survives it refusing', async () => {
  page({})
  const webkitEnterFullscreen = vi.fn(throws)
  await enterPageFullscreen()
  expect(webkitEnterFullscreen).not.toHaveBeenCalled()
  await toggleFullscreen({ webkitEnterFullscreen } as unknown as HTMLVideoElement)
  expect(webkitEnterFullscreen).toHaveBeenCalledOnce()
})
