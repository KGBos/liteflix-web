# Liteflix

A modern, Netflix-style web client for Jellyfin — full-bleed hero, hover-expand
cards, a real player, and a complete admin dashboard.

Unofficial and not affiliated with the Jellyfin project. It talks to the standard
Jellyfin REST API and runs alongside (or instead of) the official web UI.

Built against **Jellyfin 10.11.8**, with endpoints verified against that server's
own OpenAPI document — which matters, because 10.11 removed the legacy
`/Users/{userId}/...` routes that older documentation still describes.
CI plays real media through **Jellyfin 12.4** on every pull request.

![Liteflix home screen — a full-bleed hero with Continue Watching below it](docs/screenshots/home.webp)

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/library.webp" alt="A library grid of series posters with genre and sort controls"></td>
    <td width="50%"><img src="docs/screenshots/detail.webp" alt="A series detail page with logo, ratings, actions and cast"></td>
  </tr>
  <tr>
    <td>Library, with unwatched counts, genre filter and sorting</td>
    <td>Series detail — external ratings, trailer, playlists, cast and crew</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/player.webp" alt="The player with a chapter-marked scrubber and transport controls"></td>
    <td><img src="docs/screenshots/player-menu.webp" alt="The player subtitle and audio menu, showing which tracks need burning in"></td>
  </tr>
  <tr>
    <td>The player. Chapters mark the scrubber; skip ranges sit alongside them</td>
    <td>Subtitles and audio, labelled where a track has to be burned in</td>
  </tr>
</table>

![Search results grouped by library, with per-library counts](docs/screenshots/search.webp)

Search groups by library and counts each one, with a Jellyseerr filter for
things you do not have yet.

![The admin dashboard: library counts, an active session, scheduled tasks and the user list](docs/screenshots/dashboard.webp)

The dashboard, for accounts with `IsAdministrator` — everyone else is
redirected to Home. Active sessions refresh every five seconds and say whether
a stream is direct playing or being transcoded, which is the question you
actually want answered when someone reports buffering.

*Account names and the device name in this screenshot are substituted. Every
other label is exactly what the software drew.*

## Quick start

Use Node 22.13 or newer. The sign-in screen uses one Jellyfin server for
everyone. It asks for a username and password. A static site alone cannot
forward the required requests.

```bash
git clone https://github.com/KGBos/liteflix-web.git
cd liteflix-web
npm ci
# Example address reachable from the Liteflix server
printf 'JELLYFIN_TARGET=http://jellyfin.lan:8096/jellyfin\n' > .env
npm run build
npm run serve                 # http://localhost:4173
```

Use your own Jellyfin URL. Include its base path only if you set one.
For development, set `VITE_JELLYFIN_SERVER` to a browser-reachable address
and run `npm run dev` on port 5173.

## Environment variables

| Variable | Default | What it does |
| --- | --- | --- |
| `JELLYFIN_TARGET` | empty | Production destination for `/jf`, SyncPlay and administrator verification. |
| `VITE_JELLYFIN_SERVER` | empty | Direct development address and fallback for older installations. |
| `VITE_JELLYSEERR_TARGET` | empty | Initial Jellyseerr destination until saved in Dashboard → Connections. |
| `PORT` | `4173` | Port the Node server listens on. |
| `LITEFLIX_INVITE_URL` | empty | Where an invite code is redeemed. Adds a link to the sign-in page. Public: see below. |
| `LITEFLIX_APP_SERVER_URL` | empty | Server address for TV and phone apps. Adds setup steps to Settings. Public: see below. |
| `LITEFLIX_CLASSIC_URL` | empty | Standard Jellyfin web player. Adds a link to Settings. Public: see below. |
| `LITEFLIX_CONFIG` | `./liteflix.runtime.json` | Runtime configuration file. Mount its directory in containers. |
| `LITEFLIX_DIST` | `./dist` | Built website directory. |

Anyone can read the three `LITEFLIX_*_URL` values without signing in. Set only
full `http` or `https` addresses meant for the public, never an internal one.

The Node server reads the Jellyfin destination at runtime. Restart it after
changing the environment. With neither variable set, it uses an existing
`jellyfinServer` in the runtime file or returns 503 if none is configured.
No rebuild is needed. Existing direct sessions can sign out and back in to
switch to the proxy.

## Deploying

### Docker

```bash
docker compose up -d --build
```

The named volume keeps `liteflix.runtime.json` — and therefore the Jellyseerr
address — across rebuilds.

Each release from v1.21.0 on is also published as
`ghcr.io/kgbos/liteflix-web:<tag>` for amd64 and arm64. The release workflow's
summary gives the tag with its digest, so a server can pin the exact image.

#### Proxmox: one command

Run this on the **Proxmox host** with Git installed. The installer checks
the repository in a temporary directory before creating the container. It
installs the exact commit it checked.

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/KGBos/liteflix-web/main/scripts/proxmox-install.sh)"
```

Leave Version blank for the newest compatible stable tag. Legacy releases
such as `v1.19.4` ship `apollo.service` and cannot run this installation.
If no compatible tag exists, the installer stops. To opt into unreleased
code, enter `main` at the prompt or set `REF=main` for an unattended install.
Allow enough memory for a local build.

```bash
CTID=120 RAM=2048 REF=main JELLYFIN_URL=https://jellyfin.example.com \
  bash -c "$(curl -fsSL https://raw.githubusercontent.com/KGBos/liteflix-web/main/scripts/proxmox-install.sh)" -- --yes
```

Manual steps, if you'd rather do it yourself:
[docs/proxmox-lxc.md](docs/proxmox-lxc.md).

### LXC or VM, no Docker

```bash
adduser --system --group liteflix
git clone https://github.com/KGBos/liteflix-web.git /opt/liteflix && cd /opt/liteflix
# Set JELLYFIN_TARGET in /opt/liteflix/.env before starting
npm ci && npm run build
chown -R liteflix:liteflix /opt/liteflix
git config --global --add safe.directory /opt/liteflix
cp liteflix.service /etc/systemd/system/
systemctl enable --now liteflix
```

Run the updater as root inside the container. Both scripts choose the
highest stable `vMAJOR.MINOR.PATCH` tag with `liteflix.service` and a
`/jf` route in `server/index.mjs`. Explicit versions must pass those same
checks. With no compatible release the updater stops before checkout.
Use `--edge` on each update if you want the current development branch.

```bash
/opt/liteflix/scripts/update.sh              # latest compatible release
/opt/liteflix/scripts/update.sh --edge       # current main, unreleased
/opt/liteflix/scripts/update.sh --ref "$TAG" # set TAG to a compatible version first
/opt/liteflix/scripts/update.sh --force      # rebuild the selected release
```

An older installed updater runs its own selection logic until it is updated.
Use `--edge` for that first update if the available tags are legacy releases.
The updater keeps `.env` and `liteflix.runtime.json`.

### Secure contexts

Several browser APIs exist only on HTTPS or `localhost`. Liteflix avoids them, but
it is worth knowing why: `crypto.randomUUID` — used to label this browser in
Jellyfin's device list — is undefined when a page is served over plain HTTP on a
LAN address. It is called while building the `Authorization` header, so it threw
before any authenticated request was sent.

The symptom was deeply confusing: unauthenticated calls (`/System/Info/Public`,
`/Branding/Configuration`) succeeded, so the server appeared connected and
reported its version — while every authenticated call, including sign-in,
silently never happened. `getRandomValues` has no such restriction and is the
fallback.

Development on `localhost` never sees this, because localhost counts as a secure
context. Test on a real LAN address before deploying.

### HTTPS and SyncPlay

Production browsers reach Jellyfin through Liteflix at `/jf`. Forward
WebSocket upgrades for `/jf/socket` through any front-end proxy. Use HTTPS
for public access. See the [nginx example](docs/proxmox-lxc.md#6-optional-reverse-proxy).

## Licence

Liteflix is MIT. It ships one copyleft dependency — the libass WebAssembly build
that draws ASS subtitles — and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
says what that means and how to drop it.

## Stack

| Piece | Choice | Why |
| --- | --- | --- |
| Build | Vite + React 19 + TypeScript | Browser interface with a Node proxy |
| Styling | Tailwind CSS v4 | Design tokens live in `src/index.css` under `@theme` |
| Data | TanStack Query | Caching, dedupe, and infinite scroll for libraries |
| Playback | `hls.js` | Transcoded streams; direct play uses the native element |
| Types | `@jellyfin/sdk` | Generated DTOs only — HTTP goes through our own thin client |

The SDK's generated axios client is not used. A hand-rolled `fetch` wrapper
(`src/lib/api.ts`) keeps full control of URL shape and auth headers, which the
image and streaming URLs depend on.

## Layout

```
src/
  lib/
    api.ts                 JellyfinApi client, auth, image + stream URL builders
    auth.tsx               Session context, persisted to localStorage
    playback.ts            PlaybackInfo -> direct play / direct stream / transcode
    useProgressReporter.ts Start/progress/stopped reporting to the server
    queries.ts             TanStack Query hooks
    format.ts              Ticks, timecodes, progress fractions
  components/
    Billboard.tsx          Rotating full-bleed hero
    Row.tsx                Horizontal carousel with paged arrows
    MediaCard.tsx          Tile with hover-expand detail tray
    TopNav.tsx             Transparent-to-solid nav with inline search
  routes/
    Login.tsx  Home.tsx  Library.tsx  ItemDetail.tsx  Search.tsx  Player.tsx
    Settings.tsx  Admin.tsx
```

## Match score

The percentage on cards, the hero and detail pages is a real per-user score
(`src/lib/taste.ts`), not a relabelled community rating.

A taste profile is built once per session from the user's 150 most recently
played titles plus their favourites, counting **genres, studios and tags**.
Favourites weigh 3× a play, rewatches get a bonus, and recent viewing counts
about double the oldest in the window. Raw counts are square-root damped and
normalised against the strongest term, so one heavily-watched genre doesn't
flatten everything else to zero.

Scoring a candidate blends its facet affinities (75%) with the community rating
as a prior (25%). Only facets the item actually carries are scored, renormalised
by their weights — otherwise an item with no tags would be punished for the
omission rather than judged on what it has.

Deliberate choices worth knowing:

- **Cast and directors are excluded.** The `People` field is large, so rows
  don't request it, and scoring on a facet only the detail page carries would
  show two different numbers for the same title.
- **No floor.** The old fake score clamped to 50–99 so nothing ever looked bad.
  Real scores run 1–99.
- **Cold start is honest.** Under 5 watched items there is no profile, so the UI
  shows `★ 8.1` instead of inventing a match.
- **Tuning matters.** With the peak term at 40% and a lenient curve, a
  romance/drama scored 82% for a sci-fi viewer who had watched one drama.
  `PEAK_SHARE` and `AFFINITY_FOR_FULL_MARKS` exist to stop that.

Detail pages also show *why*: "90% match · Sci-Fi, Paramount".

## Home rows

Continue Watching, Next Up, Recently Added, Top Rated, then one **Recently Added
in {Library}** row per library (`/Items/Latest`, grouped so a TV library shows
series rather than 40 loose episodes), a **Collections** shelf on servers that
have any, then My List and an unwatched shelf.

The hero is drawn from **what this person actually watches**: titles they are
part-way through, plus a random pick of ones they have finished. It labels
itself — "Continue watching · S2:E3" with a progress bar and a Resume button, or
"Watch it again" — because an unexplained rewatch suggestion reads as a bug.

Randomness comes from two places: `sortBy: Random` on the server for the watched
pool, and a client shuffle seeded once per mount. The seed matters — shuffling on
every render would reorder the hero mid-view.

Backdrop art is a hard requirement, since a hero without it looks broken;
episodes inherit their series' art, which counts. An account with nothing watched
falls back to top-rated and recently-added so a new user still gets a hero.

## Collections

Jellyfin's `BoxSet` — the Lord of the Rings trilogy, Marvel in release order —
gets a home-page shelf, a nav entry and a `/collections` grid, all reading one
query (`useBoxSets`).

**Every one of those appears only on a server that actually has collections.**
The rule is stricter than "hide an empty row", because the interesting state is
the one in between: while the query is in flight we do not yet know, and
rendering optimistically means the word "Collections" arrives in the nav and
then leaves again. `src/lib/boxSets.ts` names the four outcomes — `pending`,
`failed`, `absent`, `present` — and only `present` puts anything on screen.
`absent` and `failed` are kept apart on purpose: they both hide the entry, but
the `/collections` page itself can be reached from a bookmark, and there it has
to say "this server has none" rather than pretending a failed request was an
empty one.

A single collection has no route of its own. `/browse?parentId=…` already
renders "every item matching this filter" with paging and sorting, and a box
set's members are exactly that — one more filter alongside the person and genre
ones. Two details differ inside a container: the query is **not** recursive, so
a collection holding a series lists the series and not its 62 episodes, and the
sort defaults to the server's own order, since alphabetical opens Lord of the
Rings on *The Return of the King*.

Collections use their own Primary image through `posterUrl`, the same 2:3 tile
as everything else in a row. The landscape precedence order above is untouched.

## Sign-in

Enter your Jellyfin username and password. Liteflix does not list public
accounts. A rejected login shows the same message for unknown users and
wrong passwords. Temporary limits and connection failures have separate messages.

## Search

Results are grouped by library — a **Movies** section, a **TV Shows** section,
one per custom library — with filter chips carrying per-library counts, then a
**Request a title** shelf (Jellyseerr) underneath. The Request chip narrows to
request results only.

Each library is queried separately (`/Items?parentId=…&searchTerm=…`) with the
item types that library should surface, so results arrive already grouped and a
shows library never returns loose episodes. It is one query fanning out in
parallel rather than a query per library: that keeps the counts available for
the chips even while a section is hidden, which a component-per-library
arrangement could not do without mounting them all.

## Tests

```bash
npm test          # vitest run
npm run test:watch
```

The suite deliberately covers the logic that actually broke during development,
not whatever was easiest to assert:

| Test | The bug it guards |
| --- | --- |
| `collections` | A library with no collection type fell through to `undefined`, and a recursive query then returned every season and episode |
| `boxSets` | "Has this server got collections?" has four answers, not two — treating "still loading" as "no" made the nav entry appear and then vanish |
| `playback` | A series' Play button was dead because nothing resolved which episode to start |
| `jellyseerr` | A Jellyseerr cookie belongs to the browser, so one person's session could file requests under another's account |
| `runtime` | `http://` prefixed onto `file:///etc/passwd` produced `http://file`, laundering a rejected scheme into a valid target |
| `format` | Ticks, timecodes, resume thresholds |
| `chapters` | Chapter markers arrive unordered, unnamed, doubled up on one instant, and sometimes past the end of the runtime |
| `userImages` | An avatar URL without its `tag` renders the replaced picture out of cache indefinitely, and `charAt(0)` on a name starting with an emoji draws half a surrogate pair |

Writing them was worthwhile beyond regressions: two assertions I wrote were
wrong about the code's actual contract, and arguing it out is what produced the
comment explaining why a 99%-watched episode counts as unwatched rather than
resumable.

Run the Chromium playback suite from a clean checkout:

```bash
npm ci && npx playwright install chromium && npm run test:browser
```

On Linux, use `npx playwright install --with-deps chromium` to install the
system libraries too. Pull request CI uses that command and runs this same suite.
The tests start the local app with simulated Jellyfin responses and generated
video. They check presented frames, seeking, active WebVTT subtitles, resume in
a new tab, and HLS recovery after an interrupted segment download.

Every pull request also runs a disposable Jellyfin integration test. To run it
on a Linux host with Docker, after installing the browser dependencies, use
`npm run test:jellyfin`. It pulls the pinned official image and starts Jellyfin
on an internal Docker network with memory-backed server state and generated
credentials. Chromium signs in through the app, browses the local sample movies,
plays and seeks with subtitles, and resumes in a fresh browser context after
Jellyfin reports the saved position. It also plays a separate MPEG-2 fixture
over HLS and checks Jellyfin's FFmpeg log for a software encode. The runner
removes the container, network, and temporary media when it exits.

## Failure handling

An `ErrorBoundary` wraps the routes *and*, separately, the nav — so a screen
that throws loses that screen, not the app. Verified: a malformed item that
throws mid-render shows "This screen hit a problem: people.filter is not a
function" while search and the account menu stay usable, and navigating away
recovers.

Rows show a failed state with a Retry rather than rendering nothing, because a
broken request and an empty library otherwise look identical.

## Item detail

- **Ratings** — Rotten Tomatoes critic score with fresh/rotten at their own 60%
  threshold, community rating, official rating, plus IMDb and TMDB links built
  from `ProviderIds`.
- **Genres and studios are chips**, not text: each links to `/browse` filtered
  by `genreIds` or `studioIds`.
- **Cast & Crew** — portraits from `/Items/{personId}/Images/Primary`, crew
  before cast because a director is usually why someone is looking. Each links
  to that person's own page.
- **Video & Audio** — what is actually in the file (codec, resolution, HDR,
  bitrate, size) with pickers for version, audio track and subtitle track.

Choosing tracks *before* playing is the point: the server decides audio and
burned-in subtitles when it builds the stream, so picking first means one
transcode instead of starting, switching, and restarting. The selection travels
as `/watch/:id?source=…&audio=…&subtitle=…`, and the player seeds its state from
those params. A text subtitle attaches client-side; an image one (PGS/VOBSUB)
sets the burn-in index instead, because it cannot be attached as a `<track>`.

**Mark watched** works at every level, via `POST`/`DELETE /UserPlayedItems/{id}`:
movies and episodes individually, and seasons or a whole series in one call —
the server cascades to the children. Cards carry a green tick, and their hover
tray toggles it. Because watched state moves counts, progress bars and Next Up,
the mutation invalidates broadly rather than guessing what changed.

Episode rows have **two targets on purpose**: the thumbnail plays immediately,
everything else opens that episode's own page. Clicking a title should let you
look before committing — and that page is where tracks get chosen. An episode
page links back to its series and shows `S1:E2` alongside the episode title,
since the series name alone is not enough to know where you are.

`/browse` is one grid for "everything by this person / studio / genre". Filters
live in the query string so every chip is a plain link — shareable, and Back
behaves as expected. Results collapse to movies and series, since cast credits
otherwise list forty episodes of one show.

### People

`/person/:name` is that grid with the person above it — portrait, biography,
birth date, death date where there is one, birthplace, and IMDb/TMDB links. It
renders `Browse` and hands it a header, so paging, filters and sorting exist
once. `/browse?personIds=…&name=…` was the old cast-chip destination and still
works: it redirects here rather than staying a second page showing the same
filmography.

The route is keyed by **name**, because `/Persons/{name}` is the only endpoint
that returns a biography — Jellyfin has no by-id equivalent. Names are the worst
possible path segment (`Peter O'Toole`, `Renée Zellweger`, `Samuel L. Jackson`,
and rarely a slash), so every URL carrying one is built in `src/lib/persons.ts`
and tested against those characters. Nothing interpolates a name into a URL
anywhere else. Names are also not unique, so the credit's id travels in the
query and is what filters the grid; the name only fetches the biography.

Portraits go through `imageUrl` like every other image — a person is a library
item, so `/Items/{id}/Images/Primary` serves the same picture as
`/Persons/{name}/Images/Primary` and keeps the bucketing described under
[Artwork precedence](#artwork-precedence). No second, name-keyed image helper.

Most cast have no photo and no biography, and the header degrades in two steps:
no portrait means no portrait column rather than a grey circle, and nothing at
all known means no header — just the name, one line saying the library has no
biography, and the filmography, which is what `/browse?personIds=` always was.

## Jellyseerr requests

The Jellyseerr shelf sits under the library results, because that is exactly the
moment someone wants to request something. Requesting sends it as the signed-in
person, so their own quota and approval rules apply.

### Why there's a proxy

Jellyseerr sends **no CORS headers** and answers preflight with `405`, so a
browser cannot call it cross-origin — that's enforced by the browser, not
something a client can code around. Liteflix therefore calls `/jellyseerr/...` on
its **own origin**, and whatever serves Liteflix forwards it.

`npm run dev` handles this already (`vite.config.ts`, target from
`VITE_JELLYSEERR_TARGET`). The production Node server also handles this. If you supply
your own proxy instead, add the following rule alongside the Jellyfin proxy.

```nginx
location /jellyseerr/ {
    proxy_pass http://192.168.1.3:5055/;
    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

The trailing slash on `proxy_pass` matters — it strips the `/jellyseerr` prefix,
which is what the dev proxy's `rewrite` does.

### Authentication

Each person signs in as themselves; no shared API key exists anywhere in the
client. Jellyseerr's `/api/v1/auth/jellyfin` takes a username and password and
calls Jellyfin's own login — reading its source, there is **no path for reusing
an existing Jellyfin access token** — so the password is entered once under
Settings → Jellyseerr. Liteflix never stores it: the reply is a `connect.sid`
session cookie held by the browser, which works because the proxy makes
Jellyseerr same-origin.

An API key would have been far less code, but it is admin-scoped: on a server
with a dozen accounts that hands every user full Jellyseerr control, and puts
the key somewhere any of them can read it.

### Changing the address

Dashboard → Connections holds the Jellyseerr address, and saving it takes effect
immediately — no restart. It is stored in `liteflix.runtime.json` beside the app
and read by the proxy per request.

Writing it requires Jellyfin administrator rights, and the server does not take
the client's word for that: it forwards the caller's token to the deployment’s configured Jellyfin
and checks `Policy.IsAdministrator` before writing. Rejected values never reach
the file. Targets are also normalised to an `http(s)` origin — note that naively
prepending `http://` to `file:///etc/passwd` yields `http://file`, which is why
anything already carrying a scheme is validated rather than prefixed.

This is what `npm run serve` is for. A plain static host cannot offer any of it,
because a web page cannot reconfigure nginx; served that way, Connections says
so and the address becomes read-only.

```bash
npm run build
npm run serve      # http://localhost:4173, PORT= to change
```

That server also serves the built files, so it replaces the nginx block
entirely. If you would rather keep nginx, proxy `/jellyseerr/` to Jellyseerr
there and the address simply stops being editable.

### Signing in, per user

Signing in to Liteflix signs you in to Jellyseerr as **yourself**, using the same
credentials — which works because the accounts are linked to the same Jellyfin
server. It happens while the password is still in memory during login; Liteflix
stores only the Jellyfin token, and Jellyseerr replies with its own session
cookie.

It is fire-and-forget on purpose. Not everyone has a Jellyseerr account, and
Jellyseerr being down must never stop someone signing in to their media. The
manual form under Settings stays as a fallback for when a session expires.

Two things make it actually work, both of which it lacked at first:

- **Session reads await an in-flight connect** (`settleConnect`). Otherwise the
  app renders as signed in the instant Jellyfin answers, `/auth/me` runs during
  the gap between the old cookie being cleared and the new one arriving, and a
  "not signed in" gets cached for somebody who is about to be. That produced a
  sign-in prompt after a perfectly successful login.
- **Failures are recorded, not swallowed.** The reason lives in sessionStorage
  so it survives a reload, and Settings shows it — "Signing in automatically
  didn't work: …" — rather than a bare prompt that explains nothing.

### Why requests can't land on the wrong account

Jellyseerr's session is a cookie, so it belongs to the **browser**, not to the
Liteflix account. Left alone that means one person connecting on a shared device
— or simply signing out so somebody else can sign in — would leave the next
person filing requests under the first person's name and quota.

Three things prevent it:

1. Signing out of Liteflix also signs out of Jellyseerr.
2. Signing in signs *out* of Jellyseerr first, so a failed sign-in cannot leave
   the previous person's session live.
3. Every session read compares the `jellyfinUserId` on Jellyseerr's `/auth/me`
   against the Jellyfin account signed in here. A mismatch is signed out on the
   spot and reported, rather than used.

Step 3 is the one that actually holds, because it does not depend on a clean
sign-out having happened. A session that cannot be proven to belong to the
current user is rejected — being unable to tell whose it is, is not a reason to
trust it. Accounts linked by name only (older Jellyseerr) fall back to comparing
usernames; anything unverifiable is refused.

### Degradation

Three states, all verified: connected (request buttons), reachable but not
signed in (a prompt linking to Settings), and not reachable at all (the shelf
renders nothing and Settings explains the proxy). An unconfigured install never
shows a broken panel.

### Not using the plugin

[Jellyfin-Enhanced](https://github.com/n00bcodr/Jellyfin-Enhanced) solves the
same problem by proxying through the Jellyfin server itself — its routes live at
`/JellyfinEnhanced/jellyseerr/*`, authenticate with the Jellyfin token, and
attach `X-Api-Key` plus an `X-API-User` resolved from the authenticated user
server-side. That is a good design and needs no reverse-proxy change, but it
requires installing the plugin. This build takes the proxy route instead so
Liteflix stays self-contained.

## Settings and admin

`/settings` is open to everyone. Preferences live in `localStorage` behind a
`useSyncExternalStore` store (`src/lib/settings.ts`), and each one actually does
something:

| Setting | Effect |
| --- | --- |
| Maximum quality | Caps `MaxStreamingBitrate` in the PlaybackInfo request |
| Autoplay next episode | Follows `ended` into the next episode, across seasons |
| Subtitles on by default | Enables the default text track when the stream has one |
| Reduce motion | Stops the hero crossfade and card hover scaling |

`/admin` is gated on `Policy.IsAdministrator` from `/Users/Me` — non-admins are
redirected home. The gate waits for the query to settle first, otherwise a hard
refresh would bounce admins out before their policy loaded. Eleven tabs:

- **Overview** — library counts, live sessions with transcode reasons, scheduled
  tasks you can run, recent activity, server details. Sessions and tasks poll
  every 5s.
- **General** — server name, display language, metadata language and country,
  metadata and cache paths, Quick Connect, library grouping, performance
  (encoding limit, scan and refresh concurrency, monitor delay), retention.
- **Libraries** — list, create with a server-side folder browser, rename,
  add/remove folders, per-library metadata and scanning options including
  trickplay and chapter extraction, delete.
- **Playback** — four sub-sections: Resume thresholds, Streaming (remote
  bitrate cap, chapter images), Transcoding (hardware acceleration, encoder
  preset, CRF, throttling, tone mapping, paths), Trickplay.
- **Users** — create, rename, delete, seven policy toggles, set or clear a
  password, and set or remove a profile picture.
- **Plugins** — three sub-tabs: Installed (with uninstall), Catalogue (search
  and install from the enabled repositories), and Repositories (add, remove,
  enable). Installs land on disk immediately but only load on restart.
- **Branding** — login disclaimer, custom CSS, splash screen.
- **Network** — access toggles, ports, base URL, LAN subnets, known proxies,
  and remote IP filter.
- **Connections** — Jellyseerr status, a live connection test, request
  behaviour, and the exact proxy config to paste. Admins can edit the address
  when using the Node server.
- **API Keys** — list, reveal, create by app name, revoke.
- **Activity** — full log, filterable by user vs system, with severity colouring.
- **Logs** — file list, viewer with level colouring, text filter, a
  warnings-and-errors filter, tail-follow, and download.

Config panels share `ConfigPanel` in `components/admin/controls.tsx`: it holds a
local draft, so nothing reaches the server until Save, and re-syncs whenever the
server copy changes.

### Profile pictures

Every avatar in the app — the nav, both dashboard user lists
and the user editor — is one component, `UserAvatar`, over one decision in
`src/lib/userImages.ts`. A `UserDto` with no `PrimaryImageTag` has no picture,
and that is the whole test: the fallback letter is drawn without asking the
server for an image and reading a 404 as an answer.

You change your own from Settings; an administrator can change anyone's from the
user editor. Both use the same control, and both go through `canEditUserImage`,
which the api asks again before sending — a request that should never have been
offered is a bug in whatever offered it.

Three things are worth knowing:

- **The tag is the cache key**, exactly as for item artwork. `/UserImage` is
  served with strong caching headers when the URL carries a `tag`, so an upload
  has to end with `me` and `allUsers` invalidated or every avatar keeps
  rendering the URL it already had and the browser answers from cache. The
  upload appears to have done nothing, with no error anywhere.
- **This route does not resize.** Item images take `fillWidth`/`quality` and the
  server renders to fit; against 10.11.8 `/UserImage` takes `userId`, `tag` and
  `format` and nothing else. Whatever is uploaded is what every viewer downloads
  in full to draw at 32px — so the file is scaled to a 480px long edge in a
  canvas before it is sent, and anything over 10 MB is refused before it is
  decoded at all.
- **Types are checked, not extensions.** JPEG, PNG and WebP. SVG is refused
  because it is a scriptable document that would be served back from the
  server's own origin, and GIF because the canvas resize would silently flatten
  an animated one to its first frame.

Pictures are not square: `PrimaryImageAspectRatio` decides where the crop lands.
Cover, never contain — a face letterboxed inside a circle looks broken — and a
portrait is anchored to its top edge, because cropping one down the middle takes
a band through the chin.

A cast member's photograph is unrelated to any of this. It comes from
`/Items/{personId}/Images/Primary` (see **People**), because a person is an item
and not a user.

### Branding actually applies

`/Branding/Configuration` needs no token, so the login screen reads it before
sign-in. The disclaimer renders under the form, and custom CSS is injected as a
single managed `<style>` element that is replaced on change and removed on
unmount — so it can never accumulate across renders.

### Item metadata editing

Admins get an Edit button on the detail hero, next to each season, and on
episode rows. The editor covers titles, overview, tagline, release, rating,
genres, tags, studios, and a metadata lock, plus a Refresh action with a
replace-everything variant.

Ordering is the point of it: series expose **DisplayOrder** (aired, DVD,
absolute, production, …), seasons and episodes expose their index numbers, and
an episode can set `IndexNumberEnd` for a file holding two episodes. Note that
sort overrides write `ForcedSortName`, not `SortName` — the latter is derived
and gets recomputed on the next refresh.

### Route drift in 10.11

User management moved, and the old paths are simply gone rather than deprecated:

| Action | 10.11 route |
| --- | --- |
| Update a user | `POST /Users?userId=` (not `POST /Users/{userId}`) |
| Set a password | `POST /Users/Password?userId=` |
| Update policy | `POST /Users/{userId}/Policy` |
| Create / delete | `POST /Users/New` · `DELETE /Users/{userId}` |

`UserPolicy` must round-trip whole. It carries required fields
(`AuthenticationProviderId`, `PasswordResetProviderId`) that a partial POST
would wipe, so the editor spreads the existing policy rather than sending only
the flags it shows.

### Guardrails

Deleting a user is confirmed in place, naming the account and what goes with it.
An admin cannot delete the account they are signed in with, nor toggle off their
own administrator or disabled flags — all three lock you out of this page. The
network form edits a local draft and only POSTs on Save, since a wrong value
there can make the server unreachable from this page.

## Playback

Auto asks Jellyfin for the original stream when the measured connection can
carry it. If the speed probe gives no usable reading, Auto first tries the
stream Jellyfin selects without guessing a lower cap. A failed start gets one
retry at 8 Mbps. Manual limits and measured Auto limits still apply, as do
Jellyfin's playback policies. When original playback is incompatible, Jellyfin
can remux, convert audio, or encode video as needed.

`/watch/:itemId` accepts any id. Rows and the hero hand over whatever they were
showing — often a **Series** — so `resolvePlayableItem()` steps down to a real
episode first (next-up, else the first episode). Asking the server for
PlaybackInfo on a folder is a 500, not an empty result.

`resolveStream()` then posts a device profile to `/Items/{id}/PlaybackInfo` and
follows the same resolution order as the official client:

1. **Direct play / direct stream** — `/Videos/{id}/stream.{container}?static=true`,
   played by the native video element. The timeline is the full media, so resume
   is a seek.
2. **Transcode** — the server's `TranscodingUrl`, an HLS playlist fed to `hls.js`.

Non-HLS transcodes are cut server-side at the resume point, so their clock starts
at zero. `StreamPlan.startOffsetSeconds` carries that offset, and the player adds
it back for display, seeking, and progress reports.

The device profile probes codec support at runtime (`canPlayType`) so HEVC/AV1
capable browsers direct-play instead of forcing the server to transcode. The
whole request goes in the POST body, matching the official client — splitting it
between query string and body is a path 10.11 handles poorly. If the server
rejects our profile anyway, the call is retried without it so playback degrades
to the server's defaults rather than failing outright.

API errors carry the server's response body (`ApiError.detail`), so a failed
PlaybackInfo shows Jellyfin's actual reason in the player instead of a bare 500.

## Player controls

Transport: play/pause, ±10s, previous/next episode, volume, scrubber with hover
preview and drag-to-scrub. On the right: repeat (off → all → one), cast, a subtitles/audio menu,
and a settings menu holding speed, quality, aspect ratio, and playback info.

Some choices are client-side and some cost a stream reload, because the server
decides them at transcode time:

| Change | Cost |
| --- | --- |
| Text subtitle track | Free — swaps the `<track>` element |
| Image subtitle (PGS/VOBSUB) | Reload — the server must burn it in |
| Audio track | Reload |
| Quality cap | Reload |
| Speed, aspect ratio, subtitle delay | Free |

The subtitles/audio menu also carries a subtitle delay, in 100 ms steps up to
±10s, for a track that was cut for a different release and runs ahead of the
audio. It rewrites the live cue times, always recomputed from a baseline
captured when the track loaded, so nudging it repeatedly cannot compound and
the reset lands back on the file's own timings. A burned-in track says so
instead of offering the control — those subtitles are already in the picture.
The delay is per track and per item, and survives a stream reload.

### ASS and SSA subtitles

Jellyfin converts ASS/SSA to WebVTT for the `<track>` element, and WebVTT
cannot express most of what those files say — absolute `\pos` placement, fades,
blurs, outlines, per-line fonts and colours. Worse, the conversion drops the
`[Script Info]` header, so the resolution every one of those coordinates is
measured against is not even knowable client-side.

So for those two formats — and only those two; SubRip is fine as it is, and
image tracks are burned in by the server — Liteflix fetches the file itself from
`/Videos/{id}/{source}/Subtitles/{index}/0/Stream.ass` and renders it with
[libass](https://github.com/libass/libass), compiled to WebAssembly by
[JASSUB](https://github.com/ThaUnknown/jassub), onto a canvas over the video.

The WASM is around 2 MB, so like hls.js it is behind a dynamic import and never
touches the initial bundle. Everything about it is best-effort: the `<track>`
element stays showing until libass is actually drawing, and any failure — the
fetch, the worker, the WASM, a browser without `OffscreenCanvas` — leaves it
showing. Nobody ends up with no subtitles because the better renderer did not
start.

Two controls mean something different on this path:

| Control | On `<track>` | On libass |
| --- | --- | --- |
| Subtitle delay | Shifts the cue times | Shifts the renderer's own clock |
| Subtitle size | `::cue { font-size }` | Multiplies the script's own sizes |

Size is done by rewriting the `Fontsize` column of each style and every `\fs`
override, rather than by scaling the canvas or the declared resolution: the
positions in the file are in that same coordinate space, so scaling geometry
would move every sign off the thing it labels. Colour and background settings
do not apply — an ASS file specifies its own — and the menu says so rather than
offering controls that do nothing.

Fonts come from the server's `/FallbackFont/Fonts` where an admin has
configured any (capped, since each one is fetched before the first line is
drawn), with libass's bundled Liberation Sans as the default.

Reloads resume from the current position, not from the start: `resumeTargetRef`
is set to wherever playback is before the query key changes.

Transcode reasons in the playback-info panel are parsed out of the
`TranscodingUrl` query string — the server does not return them on the media
source, which is where you would expect to find them.

### Touch gestures

A touchscreen has no hover and no second mouse button, so the video surface
carries five gestures instead:

| Gesture | Does |
| --- | --- |
| Single tap | Show the controls, or hide them |
| Double tap, left or right third | Jump ∓10s, and again for each extra tap |
| Double tap, middle third | Play/pause |
| Drag up or down, right half | Volume, with a live pill showing the level |
| Press and hold | 2× speed until released |

The middle third is deliberately not a seek zone: it is where a thumb rests,
and an accidental jump there would be the most annoying place to have one.

Volume is on the **right** half, as it is in VLC and Plex. The left half stays
inert on purpose: its conventional job is brightness, and the web has no
screen-brightness API — dimming with a black overlay would darken the picture
while leaving the backlight, and the battery it drains, exactly where they were.
A drag there is still swallowed, so it does not become a stray tap. Setting
`video.volume` is a no-op on iOS, where the property is read-only; the pill
reports what the element says afterwards rather than what was asked for, so it
stays honest until a WebAudio gain path exists.

Holding restores the rate it interrupted, read off `playbackRate` at the moment
the hold begins rather than assumed to be 1 — someone watching at 1.25× gets
1.25× back.

All five share one `pointerdown`, so the hard part is that only one of them may
win. `pressGesture.ts` classifies a press as it happens, monotonically: it
starts as a candidate tap and leaves for a swipe (past 12 px of travel) or a
hold (past 500 ms of contact), and never comes back — a flick that returns the
finger to where it started would otherwise look like a tap that never moved.
Only a press still classed as a tap on release reaches `useTapGestures` at all,
which is what stops a swipe or a hold also toggling the controls on the way out.
Movement is checked before time, so a slow drag is a swipe rather than both at
once, and the axis is committed only when one clearly dominates, so a sideways
drag cannot yank the volume. The 500 ms hold deadline sits well clear of the
300 ms double-tap window, so neither half of a double tap can reach it.

A tap is only known to be single once the double-tap window (300 ms) closes, so
the single-tap action waits that long. Mouse clicks do **not** wait — deferring
every desktop pause by a third of a second to watch for a second click would
feel broken — which is why `useTapGestures` branches on `pointerType`.

Three things this needed that are easy to miss:

- `touch-action` on the video is `none`, not `manipulation`. Both suppress
  double-tap zoom, but `manipulation` still hands vertical panning to the
  browser, which takes the pointer away mid-drag and left the volume stuck
  wherever the finger was. Nothing on the player scrolls, so there is no
  panning to give up.
- Browsers fire a **compatibility `mousemove` after every touch tap**. With the
  idle timer listening on `onMouseMove`, that re-showed the controls a moment
  before the tap gesture asked to hide them, so tap-to-hide flickered and gave
  up. The player listens on `onPointerMove` and checks `pointerType` instead.
- The control bars keep `pointer-events: auto` so their buttons work, which
  meant a *hidden* bar still swallowed taps aimed at the video behind it — and
  the bottom one covers the whole thumb-rest of a phone screen. The chrome is
  `invisible` rather than merely `opacity-0`; visibility transitions discretely,
  so it holds through the fade and stops hit-testing at the end of it.

A long press is also when Android fires `contextmenu`, and Chrome answers it
with its own video menu — "Copy video frame", "Picture in Picture". That menu
takes the pointer, so the 2x hold died at the moment it started working. The
event is suppressed only while a touch press is in flight, so a desktop
right-click still gets the browser's menu; iOS shows a callout instead of
firing the event at all, which is what `-webkit-touch-callout` handles.

### Rotating on a phone

Playback on a touchscreen takes the player fullscreen and locks it to
landscape, so a 16:9 picture fills the handset instead of using a third of it.
Fullscreen is a *precondition* of `screen.orientation.lock`, not a separate
nicety, which is why one setting controls both.

Three things it has to get right, none of them obvious:

- The lock rejects outside fullscreen, so asking unconditionally puts an
  unhandled rejection in the console of every player that opens on a laptop.
- The lock **outlives the element that set it**. A player that does not unlock
  on the way out leaves the whole site pinned sideways, including the pages
  the viewer goes back to.
- Going fullscreen is attempted once per player. Without that guard, leaving
  fullscreen puts you straight back into it and there is no way out at all.

Desktops are excluded by `pointer: coarse` — a monitor does not rotate — and
iOS Safari has no orientation lock, so it stays manual there. Off by way of
Settings → Rotate to landscape on phones.

The scrubber drags rather than only accepting taps, and its hit area reaches
8px past the drawn bar on both sides — 24px is a comfortable mouse target and a
miserable thumb one. Dragging commits **on release**: every intermediate
position on a transcoded stream would be a fresh transcode for the server to
start and abandon, so the bar and the preview follow the finger while only the
video waits.

### Trickplay thumbnails

Hovering the scrubber shows the frame at that moment. The server bakes
thumbnails into sprite sheets — one JPEG holding a `TileWidth × TileHeight`
grid — so a preview is arithmetic on a cached image rather than a request per
pixel of cursor movement. Scrubbing a two-hour film fetches a handful of sheets.

`src/lib/trickplay.ts` picks the largest variant within the drawn size, then maps
a timestamp to sheet, row and column. It holds on the final frame past the last
generated thumbnail rather than requesting a sheet that doesn't exist, and the
scrubber falls back to a plain timecode when an item has no thumbnails.

### Artwork precedence

Landscape cards follow the official client's order, which is **Thumb first**:
own Thumb → `SeriesThumbImageTag` → parent Thumb → own Backdrop → parent
Backdrop → an episode's own Primary (its screenshot).

This is why shows once looked different here. Backdrop is wide *scenery* art;
Thumb is the curated 16:9 image a library actually sets for a show. Checking
Backdrop first, and never reading `SeriesThumbImageTag` at all, meant generic art
where Jellyfin shows the intended one.

The hero deliberately does *not* follow that order (`heroBackdropUrl`): it wants
scenery, and Thumb art is often a title card that looks wrong stretched across
the page.

### Cards inherit, list rows don't

Two opposite rules, matching the official client:

| Surface | Resolver | Order |
| --- | --- | --- |
| Row / grid card | `backdropUrl` | own Thumb → **series Thumb** → parent Thumb → Backdrop |
| Episode list row | `stillUrl` | **own Primary** → own Thumb → own Backdrop → inherited |

The split is the point. A carousel mixes shows, so inheriting series art helps
you recognise one at a glance. A list of episodes inside a single season is the
opposite problem: inherit there and every row renders the identical picture.
Jellyfin's list view reads `ImageTags.Primary` before anything inherited for
exactly this reason.

Making cards prefer Thumb without adding `stillUrl` broke this — worth knowing
if either rule is ever changed again.

### Image request parameters

Compared against `jellyfin-web`'s `getCardImageUrl`, three things differed:

| | Official | Was | Now |
| --- | --- | --- | --- |
| Quality | 96 | 90 | 96 |
| Pixel ratio | `ceil(width × dpr)` | ignored | `ceil(width × min(dpr, 2))` |
| Hero width | measured | fixed 1920 | viewport width |

Pixel ratio was the significant one: without it every image on a HiDPI screen is
upscaled from a source half the resolution it needed, which is the main reason
artwork looked softer here than in Jellyfin's own client.

Two deliberate differences remain. The ratio is **capped at 2** — the official
client uses the raw value, so a 3× phone asks for a 5760px hero, which is
bandwidth far out of proportion to what a handset can show. And widths are
**snapped to buckets**, because Jellyfin caches resized images by exact
parameters: asking for 337px then 341px is two cache misses and two resizes for
what looks like the same picture.

### Shuffle and up next

**Shuffle** on a series plays every episode of the show in a random order; on a
season it shuffles that season. The queue lives in `sessionStorage`, because
each episode is its own `/watch/:id` route — anything held in React state dies
on the first advance. The player shows `Shuffling 3/8 · stop`, and next/previous
follow the queue rather than episode order, which would otherwise quietly undo
the shuffle. Jumping to an episode by hand re-syncs the position instead of
snapping back.

**Up next** carries the episode still, a countdown, and two ways out: play now,
or hide. Hiding stops the countdown as well as the card — a timer that keeps
running after you said no is the thing people dislike about this pattern. With
*Autoplay next episode* off the card still appears, but nothing happens on its
own.

*When* it appears is `upNextLeadSeconds`. Where the server has detected credits
it appears as they start, which is the moment the episode is over in every
sense but the clock; elsewhere it falls back to 45 seconds. Both ends are
clamped — never later than that fallback, and never earlier than 120s or a
quarter of the runtime, so a misdetected outro covering half an episode cannot
park the card on screen for minutes. The countdown bar fills across whatever
window this produced rather than a fixed one, so the bar and the number agree
on every episode.

Showing the card suppresses the **Skip Credits** button, which is why the two
share a timing source: two stacked prompts in the same corner is one too many,
and for an episode with a next one they lead to the same place anyway.

Two things this needed that are easy to miss: advancing reuses the same
component (`/watch/:id` only changes a param), so the clock has to be reset by
hand or the previous episode's position makes the next one look finished and the
queue skips through itself. And the fire-once guard matters, because the parent
re-renders on every `timeupdate` while the countdown sits at zero.

### Changing audio actually changes audio

Selecting a different audio track sends `AudioStreamIndex`, but that alone does
nothing when a file direct-plays: the server returns the original file untouched
and the browser plays whatever the container lists first. Picking a second
language appeared to work and didn't.

So an explicit audio choice disables **direct play** — but keeps direct stream,
since a remux can select a track and is far cheaper than a transcode. Burned-in
subtitles disable both, because painting subtitles into the picture means
re-encoding it.

That is necessary and was not sufficient. Jellyfin only applies
`AudioStreamIndex` and `SubtitleStreamIndex` when the same request also names a
`MediaSourceId`; without one it answers with the source's own defaults. Asking
for the English track on a file whose first track is French came back as a
`TranscodingUrl` carrying index 1 — the language the viewer was trying to
leave. Nothing errors and nothing warns; the choice is simply dropped.

The id is only knowable from a reply, so pinning it costs a second
`PlaybackInfo` call. It is paid solely when a track was actually chosen — a
deliberate act that already costs seconds of rebuffering — and never on
ordinary playback.

### Keyboard

| Key | Action |
| --- | --- |
| `Space` / `K` | Play / pause |
| `←` / `→` | Seek 10s (hold `Shift` for 60s) |
| `↑` / `↓` | Volume |
| `N` / `P` | Next / previous episode |
| `C` | Toggle subtitles |
| `Shift` + `C` | Chapters, where a title has them |
| `I` | Playback info |
| `F` | Fullscreen |
| `M` | Mute |
| `Esc` | Close menu, else back |

### SyncPlay

Watching together, coordinated by the server. `syncplay.tsx` holds the group
state and the REST half (create, join, leave); `socket.ts` carries the group
commands; `timeSync.ts` estimates the offset between this client's clock and the
server's, because a group command names a moment in *server* time and acting on
it needs to know how far out the local clock is.

Play, pause and seek route through `requestPlay` / `requestPause` /
`requestSeek` while in a group, so the server decides when everyone moves rather
than each client moving itself. Buffering is reported up (`reportBuffering`), so
one client stalling holds the group instead of leaving it behind.

## Status

Running against a live server: sign-in and discovery, library browsing, item
detail, playback across both the direct-play and transcode branches, SyncPlay,
and the mobile touch gestures.

Not covered by any automated test, and worth knowing before you trust a change:
anything requiring real Apple hardware (iOS Safari) or a phone's lock screen.
Browser-side behaviour is otherwise verified in headless Chromium rather than
assumed.

### Layout invariant

`Billboard`'s bottom padding must stay larger than the negative top margin
`Home` applies to the row stack. They overlap on purpose so the hero fades into
the first carousel, but if the margin wins, Continue Watching lands on top of
the Play / More Info buttons.
