#!/usr/bin/env bash
set -euo pipefail

# The Jellyfin release liteflix-server runs, from the official registry.
image=ghcr.io/jellyfin/jellyfin:12.4@sha256:fea863d0cd9ec445985d9c75fc6ed64e38a1d2766cf0c250a33d553f4fc1b771
tmp="$(mktemp -d)"
network=
container=
cleanup() {
  local failed=0
  if [[ -n "$container" ]]; then
    docker rm -fv "$container" >/dev/null || failed=1
  fi
  if [[ -n "$network" ]]; then
    docker network rm "$network" >/dev/null || failed=1
  fi
  rm -f "$tmp/media/Playback Fixture.webm" "$tmp/media/Playback Fixture.en.srt" \
    "$tmp/media/Transcode Fixture.mkv" \
    "$tmp/media/DP Fast.mp4" "$tmp/media/DP Failed.mp4" "$tmp/media/DP Slow.mp4" \
    "$tmp/media/DP Manual.mp4" "$tmp/media/DP Recovery.mp4" \
    "$tmp/media/DP Remux.mkv" "$tmp/media/DP Audio.mkv"
  rmdir "$tmp/media" "$tmp" || failed=1
  if [[ "$failed" -eq 0 ]]; then
    echo 'Removed Jellyfin fixture resources.'
  fi
  return "$failed"
}
trap 'result=$?; cleanup || result=1; exit "$result"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir "$tmp/media"
chmod 755 "$tmp" "$tmp/media"
cp tests/browser/media/playback.webm "$tmp/media/Playback Fixture.webm"
cat > "$tmp/media/Playback Fixture.en.srt" <<'SRT'
1
00:00:00,000 --> 00:00:40,000
Disposable Jellyfin subtitle
SRT

network="$(docker network create --internal "liteflix-jellyfin-${tmp##*/}")"
container="$(docker run --detach --network "$network" --tmpfs /config --tmpfs /cache \
  --mount "type=bind,src=$tmp/media,dst=/movies" "$image")"
container_ip="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$container")"
test -n "$container_ip"
export VITE_JELLYFIN_SERVER="http://$container_ip:8096"
export JELLYFIN_TARGET="$VITE_JELLYFIN_SERVER"
export LITEFLIX_CONFIG="$tmp/liteflix.runtime.json"
export VITE_JELLYSEERR_TARGET=
export VITE_BASE=/

# MPEG-2 cannot direct-play through this client's Chromium video profile.
docker exec "$container" /usr/lib/jellyfin-ffmpeg/ffmpeg -nostdin -v error \
  -i '/movies/Playback Fixture.webm' -c:v mpeg2video -an '/movies/Transcode Fixture.mkv'

ffmpeg() {
  docker exec "$container" /usr/lib/jellyfin-ffmpeg/ffmpeg -nostdin -v error "$@"
}
ffmpeg -f lavfi -i testsrc2=size=1440x1080:rate=24 -f lavfi -i sine=frequency=500 \
  -t 20 -c:v libx264 -preset ultrafast -threads 4 -pix_fmt yuv420p -b:v 8250k \
  -minrate 8250k -maxrate 8250k -bufsize 8250k -x264-params nal-hrd=cbr \
  -c:a aac -b:a 160k '/movies/DP Fast.mp4'
for scenario in Failed Slow Manual Recovery; do
  cp "$tmp/media/DP Fast.mp4" "$tmp/media/DP $scenario.mp4"
done
ffmpeg -i '/movies/DP Fast.mp4' -c copy '/movies/DP Remux.mkv'
ffmpeg -i '/movies/DP Fast.mp4' -c:v copy -c:a pcm_s16le '/movies/DP Audio.mkv'
bps="$(docker exec "$container" /usr/lib/jellyfin-ffmpeg/ffprobe -v error \
  -show_entries format=bit_rate -of default=nw=1:nk=1 '/movies/DP Fast.mp4')"
test "$bps" -gt 8000000 && test "$bps" -lt 9000000
echo "Direct Play comparison fixture: $bps bits/s (H.264/AAC, 1440x1080)."

npx playwright test --config playwright.jellyfin.config.ts
# Require the selected encoder on the same command line as the fixture input.
docker exec "$container" sh -ec '
  grep -Fh -- "/movies/Transcode Fixture.mkv" /config/log/FFmpeg.Transcode* |
    grep -Eq -- "(^|[[:space:]])-codec:v:0[[:space:]]+libx264([[:space:]]|$)"
' || { echo 'No libx264 encode command found for Transcode Fixture.mkv.' >&2; exit 1; }
echo 'Jellyfin selected libx264 for Transcode Fixture.mkv.'


# Count video encoding separately from HLS and audio encoding.
docker exec "$container" sh -ec '
  for scenario in Fast Failed Slow Manual Recovery Remux Audio; do
    command=$(grep -Fh -- "/movies/DP $scenario." /config/log/FFmpeg.* |
      grep -E -- "(^|[[:space:]])-codec:v:0[[:space:]]+" | head -n 1)
    if [ -z "$command" ]; then
      video=none
      audio=none
    else
      video=$(printf "%s\n" "$command" | sed -E "s/.*-codec:v:0 ([^ ]+).*/\1/")
      audio=$(printf "%s\n" "$command" | sed -nE "s/.*-codec:a:0 ([^ ]+).*/\1/p")
    fi
    printf "Jellyfin comparison %s video=%s audio=%s\n" "$scenario" "$video" "$audio"
    case "$scenario" in
      Remux) test "$video" = copy && test "$audio" = copy ;;
      Audio) test "$video" = copy && test "$audio" != copy && test -n "$audio" ;;
    esac
  done
'
