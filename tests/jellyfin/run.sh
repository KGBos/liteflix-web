#!/usr/bin/env bash
set -euo pipefail

# Jellyfin 10.11.11 from the official registry.
image=ghcr.io/jellyfin/jellyfin:10.11.11@sha256:ddf59965ae63fccc66dfe72384495df355c67ea5abd9cc04eb65988f9a6010d1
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
    "$tmp/media/Transcode Fixture.mkv"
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

npx playwright test --config playwright.jellyfin.config.ts
# Require the selected encoder on the same command line as the fixture input.
docker exec "$container" sh -ec '
  grep -Fh -- "/movies/Transcode Fixture.mkv" /config/log/FFmpeg.Transcode* |
    grep -Eq -- "(^|[[:space:]])-codec:v:0[[:space:]]+libx264([[:space:]]|$)"
' || { echo 'No libx264 encode command found for Transcode Fixture.mkv.' >&2; exit 1; }
echo 'Jellyfin selected libx264 for Transcode Fixture.mkv.'
