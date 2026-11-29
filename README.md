# Vivarium Dual Subtitles

A Chrome extension (Manifest V3) that shows **two subtitles at once** on [vivarium.st](https://vivarium.st):
the site's own subtitle, plus a second line in another language.

<img src="docs/screenshot-player.png" alt="Vietnamese second subtitle above the site's English subtitle" width="640"> <img src="docs/screenshot-popup.png" alt="Extension popup" width="220">

## Features

- **Second subtitle from real tracks.** The extension spots the subtitle files the player loads
  (WebVTT, SRT, ASS/SSA, TTML), subtitle lists in the site's JSON API responses, HLS subtitle renditions
  (`#EXT-X-MEDIA:TYPE=SUBTITLES`, segments joined automatically) and `<track>` / TextTrack data on the video.
- **Machine translation fallback.** If there's no real subtitle in your language, it translates the line the
  site is showing as it appears, using Google Translate (no key needed) or Chrome's on-device Translator API.
- **Download any track as .srt** from the Subtitles list, e.g. to upload it as the main subtitle in vivarium's own
  player (any format is converted to SRT).
- **Bring your own file.** Drag a `.srt` / `.vtt` / `.ass` file onto the video, or use *Load file…* in the popup.
- **Find subtitles online** with [Wyzie Subs](https://sub.wyzie.io) (needs a free API key). The TMDB id, season and
  episode come from the page URL (`/s/<title>-<tmdbId>?s=1&e=2`), or the page's IMDb link; as a last resort the
  title is looked up on IMDb's public search. A new search replaces the previous results.
- **Smart placement.** The second line sits just above the site's own subtitle, follows the player into
  fullscreen, and falls back to a native text track when only the `<video>` element is fullscreen.
- **Timing and style controls.** Offset the second line (±0.25 s / ±1 s), change position, size, color,
  background and weight. Machine translations follow the player's own subtitle timing automatically.

### Keyboard shortcuts (while the player has focus)

| Keys | Action |
| --- | --- |
| `Alt` + `[` / `Alt` + `]` | Second subtitle 0.25 s earlier / later (`Shift` for 1 s) |
| `Alt` + `\` | Reset offset |
| `Alt` + `S` | Hide / show the second subtitle |

On macOS `Alt` is the `⌥ Option` key.

## Install

1. Download the latest zip from the **Actions → CI → extension-zip** artifact (or run `npm run package`) and unzip it,
   or just clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the folder that
   contains `manifest.json`.
3. Open a title on vivarium.st, click the extension icon and choose your **second language** (it defaults to your
   browser's preferred non-English language and remembers your choice).

Works in Chrome, Edge, Brave and other Chromium browsers (version 111 or newer).

## How it works

```
 vivarium.st tab
 ├─ src/page/hook.js         MAIN world: watches fetch/XHR responses (read-only) for subtitle files,
 │                           JSON subtitle lists and HLS playlists; can fetch a URL on the page's behalf
 ├─ src/content/content.js   isolated world: registers tracks, picks the active <video>, reads the
 │                           site's subtitle line ([data-cue]), draws the second line in a shadow-DOM overlay
 └─ src/background.js        service worker: per-tab track registry (storage.session), picks which track
                             to show, downloads/joins tracks, Wyzie search, translation
```

What I learned about the site (from its public HTML/CSS):

- It's a Next.js app. The native player is a `[data-player]` element that contains the `<video>` and a
  custom subtitle element `[data-cue]` (not native `::cue` rendering). The extension reads `[data-cue]` for
  translation and to place the second line above it.
- Some sources play in third-party iframe embeds (`.Watch-module__frame iframe`). To cover those, turn on
  **Advanced → Embedded (iframe) players**. This asks for access to all sites, but the scripts only switch on
  in frames whose ancestors include vivarium.st (`location.ancestorOrigins`). Common player subtitle elements
  (JW Player, Video.js, Plyr, ArtPlayer, Vidstack, Shaka) are supported there too.
- The site sits behind an anti-bot loader, so the live site was not automated during development. Behaviour
  was checked against a local mock that copies the structure above (see *Development*). If the site changes
  its markup, the selectors are listed in `PRIMARY_SEL` in `src/content/content.js`.

### Which subtitle is shown

The second line is chosen automatically, in this order (the popup's **Using** shows which one is in use):

1. a subtitle you picked under **Subtitles** (or *Translation*, to force it). Your pick is reset whenever a new
   subtitle in your language shows up;
2. the newest real track in your second language (one already loaded first, then streams, then listed ones);
3. otherwise, machine translation of the current subtitle.

### Permissions

| Permission | Why |
| --- | --- |
| `vivarium.st` | run on the site |
| `storage` | settings (sync) and per-tab track lists (session) |
| `scripting` | register the network hook (so it can be switched off) and the optional embedded-player scripts |
| `translate.googleapis.com` | machine translation |
| `sub.wyzie.io` | optional online subtitle search |
| `v3.sg.media-imdb.com` | find an IMDb id from the title when the page doesn't expose one |
| `<all_urls>` *(optional)* | only requested if you enable embedded (iframe) players |

The network hook only reads responses; it never changes requests.

## Development

```bash
npm test            # parser / discovery unit tests (node:test, no dependencies)
npm run test:e2e    # loads the extension in Chromium against a local mock of the player (needs Playwright + ffmpeg)
npm run package     # dist/vivarium-dual-subtitles-<version>.zip
npm run icons       # re-render icons/*.png from icons/icon.svg
```

The e2e test (`test/e2e/run.js`) serves a mock page with a `[data-player]` / `<video>` / `[data-cue]` layout,
a JSON subtitle list, a WebVTT file, an HLS master playlist with segmented WebVTT, and a subtitle on a second
origin the extension can't reach directly. It checks auto-selection, sync, placement, offsets, translation
(mocked), drag-and-drop, fullscreen, HLS timestamp handling and the popup. Set `E2E_OUT=<dir>` to keep the
screenshots.

## License

MIT
