import { afterEach, describe, expect, it, vi } from 'vitest'
import { deviceProfile } from '../api'

/**
 * What the server is told this browser can play.
 *
 * This file exists because of a bug that was invisible from both ends. Liteflix
 * probed `canPlayType('video/mp4; codecs="av01…")`, Chrome truthfully said
 * yes, and that yes was then handed to the server attached to a profile whose
 * HLS container was MPEG-TS. The server believed it and remuxed AV1 into TS.
 *
 * Nothing reported a failure. hls.js demuxes TS in JavaScript and its demuxer
 * has parsers for AVC and HEVC only, so it extracted the audio, found no video
 * track it recognised, and carried on: no error event, no console warning,
 * `readyState` 4, thirty seconds buffered, `videoWidth` 0, zero frames
 * decoded. Every AV1 title in the library was a black screen with sound.
 *
 * So the rule these tests hold is narrow and absolute: a codec may only be
 * named in a profile whose container can actually carry it to a decoder.
 */

/*
  These tests run in node, like the rest of this suite, so the browser the
  profile is built from is supplied rather than present. `deviceProfile` asks
  exactly two things — a `<video>` element's `canPlayType` and `MediaSource` —
  and stubbing those two is the whole of what a DOM would be needed for.
*/
function browser(canPlayType: (type: string) => string, mediaSource: unknown) {
  vi.stubGlobal('document', { createElement: () => ({ canPlayType }) })
  vi.stubGlobal('MediaSource', mediaSource)
}

/** A browser that plays everything, which is what makes the TS list a choice. */
function allCodecs() {
  browser(() => 'probably', { isTypeSupported: () => true })
}

/** Only H.264, and no MSE at all — the far end of the range. */
function h264Only() {
  browser((type) => (type.includes('avc1') ? 'probably' : ''), undefined)
}

/** Desktop Chrome: Opus and FLAC in MP4, and no Dolby of any kind. */
function chromeLike() {
  browser(() => 'probably', { isTypeSupported: (t: string) => !/ac-3|ec-3/.test(t) })
}

/** Safari, which is the other way round on Dolby. */
function safariLike() {
  browser(() => 'probably', { isTypeSupported: (t: string) => !/opus/.test(t) })
}

type Profile = {
  Container?: string
  Type?: string
  Protocol?: string
  VideoCodec?: string
  AudioCodec?: string
}

const hlsVideo = (profiles: Profile[]) =>
  profiles.filter((p) => p.Type === 'Video' && p.Protocol === 'hls')

const codecsOf = (p: Profile | undefined) => (p?.VideoCodec ?? '').split(',').filter(Boolean)

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the HLS transcoding profiles', () => {
  it('never offers AV1 in an MPEG-TS segment', () => {
    allCodecs()
    const ts = hlsVideo(deviceProfile().TranscodingProfiles).filter((p) => p.Container === 'ts')

    // The whole bug, in one assertion. hls.js cannot demux AV1 out of TS, and
    // it fails by producing silence from the video track rather than an error.
    expect(ts.length).toBeGreaterThan(0)
    for (const profile of ts) {
      expect(codecsOf(profile)).not.toContain('av1')
    }
  })

  it('keeps HEVC out of MPEG-TS too, as jellyfin-web does in a browser', () => {
    // jellyfin-web allows HEVC in TS only on Tizen, webOS and Vidaa. Liteflix is
    // a browser client, and this path was never verified here either — so it
    // goes down the fMP4 route with AV1 rather than being assumed to work.
    allCodecs()
    const ts = hlsVideo(deviceProfile().TranscodingProfiles).filter((p) => p.Container === 'ts')
    for (const profile of ts) {
      expect(codecsOf(profile)).toEqual(['h264'])
    }
  })

  it('offers AV1 in fMP4, which is how it reaches the decoder intact', () => {
    allCodecs()
    const fmp4 = hlsVideo(deviceProfile().TranscodingProfiles).find((p) => p.Container === 'mp4')

    // Without this the server transcodes AV1 to H.264 instead: correct
    // picture, but CPU spent every play undoing a perfectly good encode.
    expect(codecsOf(fmp4)).toContain('av1')
    expect(codecsOf(fmp4)).toContain('hevc')
  })

  /*
    Both HLS profiles name h264, and Jellyfin takes the first that can carry
    the codec it picked. fMP4 has to come first or the TS entry wins every
    ordinary stream and the new profile is never reached.
  */
  it('puts fMP4 ahead of MPEG-TS, because the first match wins', () => {
    allCodecs()
    const containers = hlsVideo(deviceProfile().TranscodingProfiles).map((p) => p.Container)
    expect(containers).toEqual(['mp4', 'ts'])
  })

  it('still has a working profile where there is no MSE to feed', () => {
    h264Only()
    const hls = hlsVideo(deviceProfile().TranscodingProfiles)

    // TS is the fallback, not dead code — and it degrades to the one codec
    // that has always worked rather than to nothing at all.
    expect(hls.map((p) => p.Container)).toEqual(['ts'])
    expect(codecsOf(hls[0])).toEqual(['h264'])
  })

  it('does not name a codec the browser said it cannot decode', () => {
    h264Only()
    for (const profile of deviceProfile().TranscodingProfiles as Profile[]) {
      expect(codecsOf(profile)).not.toContain('av1')
      expect(codecsOf(profile)).not.toContain('hevc')
    }
  })
})

/*
  The same mistake, one field across. `AudioCodec` was the fixed string
  'aac,mp3' on both HLS profiles, so a library encoded in anything else had
  its audio re-encoded on every play — ffmpeg started, the viewer waited for
  it, and the server spent CPU turning Opus into AAC for a browser that
  decodes Opus natively. Every playback measured against the library this was
  written for came back `TranscodeReasons=AudioCodecNotSupported`.
*/
const audioOf = (p: Profile | undefined) => (p?.AudioCodec ?? '').split(',').filter(Boolean)

const fmp4Of = (profiles: Profile[]) =>
  hlsVideo(profiles).find((p) => p.Container === 'mp4')
const tsOf = (profiles: Profile[]) => hlsVideo(profiles).find((p) => p.Container === 'ts')

describe('the HLS audio codecs', () => {
  it('offers Opus in fMP4, so Opus audio is not re-encoded to reach a browser', () => {
    chromeLike()
    expect(audioOf(fmp4Of(deviceProfile().TranscodingProfiles))).toContain('opus')
  })

  it('never offers Opus in MPEG-TS, where it has no home', () => {
    chromeLike()
    expect(audioOf(tsOf(deviceProfile().TranscodingProfiles))).not.toContain('opus')
  })

  it('keeps AAC and MP3 unconditionally, probe or no probe', () => {
    // These are what shipped and what works. A probe answering oddly on some
    // browser must not be able to turn this fix into a regression.
    h264Only()
    const ts = audioOf(tsOf(deviceProfile().TranscodingProfiles))
    expect(ts).toEqual(['aac', 'mp3'])
  })

  it('does not offer Dolby to a browser that cannot decode it', () => {
    // Desktop Chrome ships no AC-3 or E-AC-3. Claiming otherwise buys a
    // direct stream the browser then cannot play.
    chromeLike()
    const fmp4 = audioOf(fmp4Of(deviceProfile().TranscodingProfiles))
    expect(fmp4).not.toContain('ac3')
    expect(fmp4).not.toContain('eac3')
  })

  it('does offer it to one that can', () => {
    safariLike()
    const fmp4 = audioOf(fmp4Of(deviceProfile().TranscodingProfiles))
    expect(fmp4).toContain('ac3')
    expect(fmp4).toContain('eac3')
    // ...and still asks before offering, rather than listing everything.
    expect(fmp4).not.toContain('opus')
  })

  it('asks MSE rather than the media element, because MSE is what gets fed', () => {
    // canPlayType answers for the <video> element. hls.js hands fMP4 segments
    // to Media Source Extensions, which is a different support matrix — so a
    // browser whose element says yes to everything and whose MSE says no to
    // everything must end up with the unconditional pair and nothing else.
    browser(() => 'probably', { isTypeSupported: () => false })
    const fmp4 = deviceProfile().TranscodingProfiles as Profile[]
    for (const p of fmp4) {
      expect(audioOf(p)).not.toContain('opus')
    }
  })
})

describe('the direct play profiles', () => {
  /*
    Untouched by the fix and asserted so they stay that way. An MP4 or WebM
    file holding AV1 is handed to the media element whole — no hls.js, no
    demuxing in JavaScript — and Chrome decodes it natively. The bug was never
    about AV1; it was about the container it was being poured into.
  */
  it('still direct-plays AV1 from a real MP4 container', () => {
    allCodecs()
    const mp4 = (deviceProfile().DirectPlayProfiles as Profile[]).find(
      (p) => p.Container === 'mp4,m4v',
    )
    expect(codecsOf(mp4)).toContain('av1')
  })
})
