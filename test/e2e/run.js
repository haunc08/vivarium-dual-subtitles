/*
 * End-to-end test: loads the extension in Chromium against a local mock of vivarium.st's player.
 * Usage: node test/e2e/run.js   (needs Playwright + ffmpeg)
 */
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = process.env.E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'vds-e2e-'));
fs.mkdirSync(OUT, { recursive: true });
const FIX = path.join(__dirname, 'fixtures');

function log(...a) { console.log('[e2e]', ...a); }
let failures = 0;
function check(cond, msg) {
  if (cond) log('PASS', msg);
  else { failures++; log('FAIL', msg); }
}

// ---- fixtures ----------------------------------------------------------------
const clip = path.join(OUT, 'clip.webm');
if (!fs.existsSync(clip)) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10', '-t', '40', '-c:v', 'libvpx', '-b:v', '80k', clip]);
}
const fmt = (s) => { const m = Math.floor(s / 60); const x = (s % 60).toFixed(3).padStart(6, '0'); return `00:${String(m).padStart(2, '0')}:${x}`; };
const EN = Array.from({ length: 20 }, (_, i) => ({ s: i * 2, e: i * 2 + 1.8, t: `English line ${i}` }));
const enVtt = 'WEBVTT\n\n' + EN.map((c) => `${fmt(c.s).slice(3)} --> ${fmt(c.e).slice(3)}\n${c.t}`).join('\n\n');
const viSrt = EN.map((c, i) => `${i + 1}\n${fmt(c.s).replace('.', ',')} --> ${fmt(c.e).replace('.', ',')}\nDòng tiếng Việt ${i}`).join('\n\n');
const jaSegs = [0, 1].map((k) => 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n' + EN.slice(k * 10, k * 10 + 10).map((c, j) => `${fmt(c.s + 10).slice(3)} --> ${fmt(c.e + 10).slice(3)}\n日本語の行 ${k * 10 + j}`).join('\n\n'));

const routes = {
  '/': ['text/html', fs.readFileSync(path.join(FIX, 'index.html'))],
  '/clip.webm': ['video/webm', fs.readFileSync(clip)],
  '/subs/en.vtt': ['text/vtt', enVtt],
  '/subs/vi.srt': ['application/x-subrip', viSrt],
  '/api/subtitles': ['application/json', () => JSON.stringify({ results: [
    { id: 1, url: '/subs/en.vtt', language: 'en', display: 'English' },
    { id: 2, url: `http://127.0.0.1:${PORT}/subs/vi.srt`, language: 'vi', display: 'Vietnamese', format: 'srt' },
  ] })],
  '/hls/master.m3u8': ['application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="日本語",LANGUAGE="ja",URI="ja/index.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,SUBTITLES="s"\nv.m3u8'],
  '/hls/ja/index.m3u8': ['application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-TARGETDURATION:20\n#EXTINF:20,\nseg0.vtt\n#EXTINF:20,\nseg1.vtt\n#EXT-X-ENDLIST'],
  '/hls/ja/seg0.vtt': ['text/vtt', jaSegs[0]],
  '/hls/ja/seg1.vtt': ['text/vtt', jaSegs[1]],
};

let PORT = 0;
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  const r = routes[p];
  if (!r) { res.writeHead(404); return res.end('nope'); }
  const raw = typeof r[1] === 'function' ? r[1]() : r[1];
  const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  // CORS only for the "site" origin, never for the extension.
  if (req.headers.origin && /^http:\/\/localhost:\d+$/.test(req.headers.origin)) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  if (p.endsWith('.webm') && req.headers.range) {
    const [a, b] = req.headers.range.replace('bytes=', '').split('-');
    const start = +a; const end = b ? +b : body.length - 1;
    res.writeHead(206, { 'Content-Type': r[0], 'Content-Range': `bytes ${start}-${end}/${body.length}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
    return res.end(body.subarray(start, end + 1));
  }
  res.writeHead(200, { 'Content-Type': r[0], 'Content-Length': body.length, 'Accept-Ranges': 'bytes' });
  res.end(body);
});

// ---- build a test copy of the extension that also matches localhost -----------
function buildExtension() {
  const dir = path.join(OUT, 'ext');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(ROOT, dir, { recursive: true, filter: (s) => !/node_modules|\.git($|\/)|\/test\//.test(s) });
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  // Pages on localhost are "the site". 127.0.0.1 is a foreign subtitle CDN the extension has no access to,
  // which exercises the fetch-through-the-page fallback.
  for (const cs of mf.content_scripts) cs.matches.push('http://localhost/*');
  mf.host_permissions.push('http://localhost/*');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf, null, 2));
  return dir;
}

async function overlayText(page) {
  return page.evaluate(() => {
    const h = document.querySelector('vds-dual-subtitles');
    if (!h || h.style.display === 'none') return null;
    return h.shadowRoot.querySelector('.line').textContent;
  });
}

async function waitFor(fn, timeout = 15000, every = 200) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, every));
  }
  return last;
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = (PORT = server.address().port);
  const base = `http://localhost:${port}/`;
  const extDir = buildExtension();
  log('extension at', extDir, 'server', base);

  fs.rmSync(path.join(OUT, 'profile'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(path.join(OUT, 'profile'), {
    channel: 'chromium',
    headless: true,
    // Non-ASCII download names need a UTF-8 locale (bare containers often have none).
    env: Object.assign({}, process.env, { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }),
    viewport: { width: 1100, height: 640 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--autoplay-policy=no-user-gesture-required'],
  });

  // Mock Google Translate for the service worker.
  let translateCalls = 0;
  await ctx.route('https://translate.googleapis.com/**', (route) => {
    translateCalls++;
    const q = new URL(route.request().url()).searchParams.get('q') || '';
    route.fulfill({ contentType: 'application/json', body: JSON.stringify([[[`[vi] ${q}`, q, null, null]], null, 'en']) });
  });

  let sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'));
  const extId = new URL(sw.url()).host;
  log('extension id', extId);
  await sw.evaluate(() => chrome.storage.sync.set({ secondaryLang: 'vi' }));
  const hookReady = await waitFor(() => sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).some((s) => s.id === 'vds-hook')));
  check(hookReady, 'network hook content script registered');

  const page = await ctx.newPage();
  page.on('console', (m) => { if (/VDS|error/i.test(m.text())) log('console:', m.text()); });
  await page.goto(base);
  await page.evaluate(() => document.getElementById('v').play());

  // 1) Auto mode picks the listed Vietnamese track (loaded via page-fetch fallback, no localhost permission).
  const vi = await waitFor(async () => { const t = await overlayText(page); return t && /Dòng tiếng Việt/.test(t) ? t : null; });
  check(!!vi, 'auto mode shows Vietnamese subtitle from JSON-listed track: ' + JSON.stringify(vi));

  // Correct timing: overlay line index matches the site's English cue index (sample while both are visible).
  const pair = await waitFor(() => page.evaluate(() => {
    const h = document.querySelector('vds-dual-subtitles');
    const en = document.querySelector('[data-cue]').textContent;
    const vi = h && h.shadowRoot.querySelector('.line').textContent;
    return en && vi && /\d$/.test(en) ? { en, vi } : null;
  }), 8000, 100);
  const ie = pair && (pair.en.match(/(\d+)$/) || [])[1];
  const iv = pair && (pair.vi.match(/(\d+)$/) || [])[1];
  check(ie && ie === iv, `secondary in sync with primary (${JSON.stringify(pair)})`);

  // Placement: secondary sits above the site's subtitle.
  const geo = await waitFor(() => page.evaluate(() => {
    const h = document.querySelector('vds-dual-subtitles');
    const cueEl = document.querySelector('[data-cue]');
    if (!cueEl.textContent || !h.shadowRoot.querySelector('.line').textContent) return null;
    const line = h.shadowRoot.querySelector('.line').getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(cueEl);
    const cue = range.getBoundingClientRect();
    const vid = document.getElementById('v').getBoundingClientRect();
    return { lineBottom: line.bottom, lineTop: line.top, cueTop: cue.top, vidTop: vid.top, vidBottom: vid.bottom };
  }), 8000, 100);
  check(geo && geo.lineBottom <= geo.cueTop + 1 && geo.lineTop > geo.vidTop, 'secondary rendered above primary inside the video: ' + JSON.stringify(geo));
  await page.screenshot({ path: path.join(OUT, '1-auto-track.png') });

  // Background state, read straight from storage.session (keyed by the page URL we navigated to).
  const readState = async (pageUrl = base) => sw.evaluate(async (url) => {
    const all = await chrome.storage.session.get(null);
    const key = Object.keys(all).find((k) => k.startsWith('tab:') && all[k].pageUrl === url);
    return key ? Object.assign({ tabId: +key.slice(4) }, all[key]) : null;
  }, pageUrl);
  let st = await readState();
  const srcs = st.tracks.map((t) => `${t.source}:${t.lang}:${t.hasCues}:${t.url}`).sort();
  check(st.tracks.some((t) => t.source === 'captured' && t.lang === 'en' && t.hasCues), 'captured the site-loaded English VTT: ' + srcs.join(', '));
  check(st.tracks.some((t) => t.lang === 'vi' && t.hasCues), 'Vietnamese listed track was loaded');

  // Extension page used to send messages like the popup does.
  const tabId1 = st.tabId;
  const extPage = await ctx.newPage();
  await extPage.goto(`chrome-extension://${extId}/src/popup/popup.html?tab=${tabId1}`);
  const ext = (msg) => extPage.evaluate((m) => new Promise((res) => chrome.runtime.sendMessage(m, res)), msg);
  await page.bringToFront();

  // 2) Offset buttons shift the secondary.
  await ext({ type: 'vds:offset', delta: 0.25, tabId: tabId1 });
  await ext({ type: 'vds:offset', delta: 0.25, tabId: tabId1 });
  st = await waitFor(async () => { const s = await readState(); return s.offset === 0.5 ? s : null; }, 3000);
  check(st && st.offset === 0.5, 'offset adjusts to +0.5s');
  await ext({ type: 'vds:offset', reset: true, tabId: tabId1 });
  await page.keyboard.press('Alt+BracketRight');
  st = await waitFor(async () => { const s = await readState(); return s.offset === 0.25 ? s : null; }, 3000);
  check(st && st.offset === 0.25, 'Alt+] shortcut shifts the second subtitle');
  await page.keyboard.press('Alt+Backslash');
  const altT = await page.evaluate(() => {
    const e = new KeyboardEvent('keydown', { key: 't', code: 'KeyT', altKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  });
  check(!altT, 'Alt+T is no longer intercepted');

  // 3) Choosing "Machine translation" translates what the site shows in [data-cue].
  await ext({ type: 'vds:select', secondaryId: 'translate', tabId: tabId1 });
  const tr = await waitFor(async () => { const t = await overlayText(page); return t && /^\[vi\] English line/.test(t) ? t : null; });
  check(!!tr, 'translate mode shows machine translation of the primary line: ' + JSON.stringify(tr));
  check(translateCalls > 0, 'translation requests went through the background (' + translateCalls + ' calls)');
  await page.screenshot({ path: path.join(OUT, '2-translate.png') });

  // 3-) Pausing keeps the second line even when the site hides its own subtitle while paused.
  await page.evaluate(() => { document.getElementById('v').pause(); document.querySelector('[data-cue]').style.display = 'none'; });
  await page.waitForTimeout(1200);
  const pausedTr = await overlayText(page);
  check(!!pausedTr && /^\[vi\] English line/.test(pausedTr), 'second line stays visible while paused: ' + JSON.stringify(pausedTr));
  await page.evaluate(() => { document.querySelector('[data-cue]').style.display = ''; document.getElementById('v').play(); });

  // 3a) A manual pick is dropped when a new subtitle in the chosen language shows up.
  await ext({ type: 'vds:select', secondaryId: 'translate', tabId: tabId1 });
  await ext({ type: 'vds:add-tracks', tabId: tabId1, tracks: [{ url: 'http://localhost/extra.vi.srt', lang: 'vi', label: 'Extra vi', source: 'remote' }] });
  const reset = await waitFor(async () => { const s = await readState(); return s.secondaryId === null ? s : null; }, 3000);
  check(!!reset, 'a new Vietnamese subtitle resets the manual pick to automatic');
  await ext({ type: 'vds:remove-track', tabId: tabId1, trackId: reset.tracks.find((t) => t.label === 'Extra vi').id });

  // 3b) "mode" from older versions is ignored: Auto is always used.
  await sw.evaluate(() => chrome.storage.sync.set({ mode: 'off' }));
  await ext({ type: 'vds:select', secondaryId: null, tabId: tabId1 });
  const stillAuto = await waitFor(async () => { const t = await overlayText(page); return t && /Dòng tiếng Việt/.test(t) ? t : null; });
  check(!!stillAuto, 'stored legacy mode is ignored, Auto picks the Vietnamese track again');

  // 4) Drag & drop a local file onto the video.
  const dropped = await page.evaluate(async () => {
    const srt = Array.from({ length: 20 }, (_, i) => `${i + 1}\n00:00:${String(i * 2).padStart(2, '0')},000 --> 00:00:${String(i * 2 + 1).padStart(2, '0')},800\nDropped ${i}`).join('\n\n');
    const dt = new DataTransfer();
    dt.items.add(new File([srt], 'mine.fr.srt', { type: 'application/x-subrip' }));
    const v = document.getElementById('v');
    const r = v.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 50, clientY: r.top + 50 };
    v.dispatchEvent(new DragEvent('dragover', opts));
    v.dispatchEvent(new DragEvent('drop', opts));
    return true;
  });
  const dropText = await waitFor(async () => { const t = await overlayText(page); return t && /^Dropped \d+/.test(t) ? t : null; });
  check(dropped && !!dropText, 'dropped subtitle file becomes the second subtitle: ' + JSON.stringify(dropText));

  // 4b) Fullscreen: on the player container the overlay moves inside it; on the bare <video> a native track is used.
  await page.evaluate(() => {
    const b = document.createElement('button');
    b.id = 'fsbtn';
    b.textContent = 'fs';
    b.style.cssText = 'position:fixed;top:0;left:0;z-index:9';
    b.onclick = () => document.querySelector(window.__fsTarget || '[data-player]').requestFullscreen();
    document.body.appendChild(b);
  });
  await page.click('#fsbtn');
  const fsOk = await waitFor(() => page.evaluate(() => {
    const fs = document.fullscreenElement;
    const h = document.querySelector('vds-dual-subtitles');
    return !!fs && fs.contains(h) && h.style.display !== 'none' && /Dropped/.test(h.shadowRoot.querySelector('.line').textContent);
  }), 8000);
  check(fsOk, 'overlay follows the player container into fullscreen');
  await page.screenshot({ path: path.join(OUT, '2b-fullscreen.png') });
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForTimeout(300);
  await page.evaluate(() => { window.__fsTarget = '#v'; });
  await page.click('#fsbtn');
  const nativeOk = await waitFor(() => page.evaluate(() => {
    const v = document.getElementById('v');
    if (document.fullscreenElement !== v) return false;
    const tt = Array.from(v.textTracks).find((t) => t.label === 'Dual subtitles');
    return !!tt && tt.mode === 'showing' && tt.cues && tt.cues.length === 1 && /Dropped/.test(tt.cues[0].text);
  }), 8000);
  check(nativeOk, 'video-element fullscreen falls back to a native text track');
  await page.evaluate(() => document.exitFullscreen());

  // 4c) Seeking keeps sync; a positive offset delays the second subtitle.
  await page.evaluate(() => { const v = document.getElementById('v'); v.pause(); v.currentTime = 12.5; });
  const seeked = await waitFor(async () => { const t = await overlayText(page); return t === 'Dropped 6' ? t : null; }, 5000);
  check(seeked === 'Dropped 6', 'after seeking to 12.5s the second subtitle is cue 6: ' + JSON.stringify(seeked));
  await ext({ type: 'vds:offset', delta: 2, tabId: tabId1 });
  const delayed = await waitFor(async () => { const t = await overlayText(page); return t === 'Dropped 5' ? t : null; }, 5000);
  check(delayed === 'Dropped 5', 'offset +2s shows the cue from 2s earlier: ' + JSON.stringify(delayed));
  await ext({ type: 'vds:offset', reset: true, tabId: tabId1 });
  await page.evaluate(() => document.getElementById('v').play());

  // 4d) Wyzie search: results become tracks, and a new search replaces the previous results.
  let wyzieRound = 0;
  await ctx.route('https://sub.wyzie.io/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/search') {
      wyzieRound++;
      const n = wyzieRound === 1 ? 3 : 1;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(Array.from({ length: n }, (_, i) => ({
        id: `r${wyzieRound}-${i}`, url: `https://sub.wyzie.io/c/r${wyzieRound}-${i}.srt`, format: 'srt', display: 'Found',
        language: u.searchParams.get('language') || 'vi', media: `Release ${wyzieRound}.${i}`, isHearingImpaired: false })) ) });
    }
    return route.fulfill({ contentType: 'application/x-subrip', body: '1\n00:00:00,000 --> 00:00:30,000\nWyzie line' });
  });
  await sw.evaluate(() => chrome.storage.sync.set({ wyzieKey: 'test-key' }));
  const w1 = await ext({ type: 'vds:wyzie', tabId: tabId1, id: '1418', season: '1', episode: '2', language: 'vi' });
  const w2 = await ext({ type: 'vds:wyzie', tabId: tabId1, id: '1418', season: '1', episode: '2', language: 'vi' });
  const wst = await readState();
  const wy = wst.tracks.filter((t) => t.source === 'wyzie');
  check(w1.ok && w1.value.count === 3 && w2.ok && w2.value.count === 1 && wy.length === 1 && /Release 2/.test(wy[0].label),
    'second Wyzie search replaces the first results: ' + wy.map((t) => t.label).join(', '));

  // 5) HLS subtitle renditions: discovered from master playlist and joined from segments.
  const page2 = await ctx.newPage();
  await page2.goto(base + '?hls=1');
  await page2.evaluate(() => document.getElementById('v').play());
  await sw.evaluate(() => chrome.storage.sync.set({ secondaryLang: 'ja' }));
  const ja = await waitFor(async () => { const t = await overlayText(page2); return t && /日本語の行/.test(t) ? t : null; }, 20000);
  check(!!ja, 'HLS WebVTT rendition is discovered, joined and shown: ' + JSON.stringify(ja));
  const pair2 = await page2.evaluate(() => {
    const h = document.querySelector('vds-dual-subtitles');
    return { en: document.querySelector('[data-cue]').textContent, ja: h.shadowRoot.querySelector('.line').textContent, t: document.getElementById('v').currentTime };
  });
  const ie2 = +(pair2.en.match(/(\d+)$/) || [])[1];
  const ij2 = +(pair2.ja.match(/(\d+)$/) || [])[1];
  // The ja segments were authored 10s later, with an MPEGTS map of 10s that should cancel out relative to the first segment.
  check(Number.isFinite(ij2) && ij2 === ie2 - 5, `HLS timestamp normalisation (en=${pair2.en}, ja=${pair2.ja})`);
  await page2.screenshot({ path: path.join(OUT, '3-hls.png') });

  // 6) Popup renders with the tab's tracks.
  const st2 = (await readState(base + '?hls=1')).tabId;
  const popup = await ctx.newPage();
  await popup.setViewportSize({ width: 360, height: 900 });
  await popup.goto(`chrome-extension://${extId}/src/popup/popup.html?tab=${st2}`);
  await popup.waitForSelector('#tracks li', { state: 'attached' });
  await popup.waitForTimeout(300);
  const order = await popup.evaluate(() => [...document.querySelectorAll('main > .card')].map((c) => c.id).filter(Boolean));
  check(order.indexOf('tracksCard') < order.indexOf('findCard'), 'with page tracks, Tracks comes before Find subtitles: ' + order.join(' > '));
  check(await popup.$eval('#tracksCard', (d) => d.open), 'with page tracks, Tracks is expanded');
  check(await popup.$eval('#tracksCard', (d) => !!d.querySelector('#loadFile')), 'Load file lives in the Tracks section');
  check(await popup.$eval('#timingCard', (d) => d.open), 'Timing is expanded while a real track is used');
  await ext({ type: 'vds:select', secondaryId: 'translate', tabId: st2 });
  const timingClosed = await waitFor(() => popup.$eval('#timingCard', (d) => !d.open && /synced/.test(d.querySelector('summary').textContent)), 4000);
  check(timingClosed, 'Timing collapses (and shows "synced") while translating');
  await ext({ type: 'vds:select', secondaryId: null, tabId: st2 });
  check(!(await popup.$eval('#findCard', (d) => d.open)), 'Find subtitles is collapsed when the page already has a track in the language');
  await popup.evaluate(() => { document.getElementById('tracksCard').open = false; });
  const items = await popup.$$eval('#tracks li', (lis) => lis.map((l) => l.textContent.trim()));
  check(items.some((t) => /日本語/.test(t)), 'popup lists detected tracks: ' + items.length + ' items');
  check(!items.some((t) => /English/.test(t)), 'popup hides tracks in other languages');
  await popup.evaluate(() => { document.getElementById('tracksCard').open = true; });
  const [download] = await Promise.all([popup.waitForEvent('download'), popup.click('#tracks .dl')]);
  const dlPath = path.join(OUT, 'dl.srt');
  await download.saveAs(dlPath);
  const dlText = fs.readFileSync(dlPath, 'utf8');
  check(/\.ja\.srt$/.test(download.suggestedFilename()) && /^1\n00:00:10,000 --> 00:00:11,800\n日本語の行 0\n\n2\n/.test(dlText),
    'download button saves the track as .srt: ' + download.suggestedFilename());
  await popup.evaluate(() => { document.getElementById('tracksCard').open = false; });
  const width = await popup.evaluate(() => document.documentElement.scrollWidth);
  check(width <= 360, 'popup does not grow wider than 360px (' + width + ')');
  await popup.screenshot({ path: path.join(OUT, '4-popup.png'), fullPage: true });
  await popup.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
  await popup.waitForTimeout(400);
  await popup.screenshot({ path: path.join(OUT, '5-popup-open.png'), fullPage: true });

  // 7) Popup buttons are disabled until inputs are filled.
  await sw.evaluate(() => chrome.storage.sync.set({ wyzieKey: '' }));
  const fresh = await ctx.newPage();
  await fresh.goto(`chrome-extension://${extId}/src/popup/popup.html?tab=${st2}`);
  await fresh.waitForTimeout(300);
  await fresh.evaluate(() => { document.getElementById('findCard').open = true; });
  const before = await fresh.$eval('#saveKey', (b) => b.disabled);
  await fresh.fill('#newKey', 'abc');
  const after = await fresh.$eval('#saveKey', (b) => b.disabled);
  check(before && !after, 'Save key is disabled until a key is typed');
  // Make the stored context stale, then check that saving the key rescans the page.
  await sw.evaluate(async (tid) => {
    const k = 'tab:' + tid;
    const got = await chrome.storage.session.get(k);
    got[k].context = { tmdb: '999', season: '9' };
    await chrome.storage.session.set(got);
  }, st2);
  await page2.evaluate(() => {
    history.replaceState(null, '', '/s/the-big-bang-theory-1418?hls=1&w=1&s=1&e=2');
    const a = document.createElement('a');
    a.href = 'https://www.imdb.com/title/tt0898266/';
    a.textContent = 'IMDb';
    document.body.appendChild(a);
  });
  await page2.waitForTimeout(1500); // let the content script notice the new URL first
  await fresh.click('#saveKey');
  await fresh.waitForSelector('#searchForm:not([hidden])');
  const filled = await waitFor(() => fresh.evaluate(() => {
    const v = (id) => document.getElementById(id).value;
    return v('ctxId') === '1418' && v('ctxSeason') === '1' && v('ctxEpisode') === '2' ? [v('ctxId'), v('ctxSeason'), v('ctxEpisode')] : null;
  }), 5000);
  check(!!filled, 'saving the key rescans the page and fills id/season/episode: ' + JSON.stringify(filled));
  const ctxNow = (await sw.evaluate(async (tid) => (await chrome.storage.session.get('tab:' + tid))['tab:' + tid].context, st2));
  check(ctxNow.imdb === 'tt0898266', 'rescan also picks up the IMDb id from the page link: ' + ctxNow.imdb);
  await fresh.fill('#ctxId', '');
  check(!(await fresh.$eval('#wyzieSearch', (b) => b.disabled)), 'Search stays enabled without an id when the title is known (IMDb lookup)');
  await sw.evaluate(async (tid) => {
    const k = 'tab:' + tid;
    const got = await chrome.storage.session.get(k);
    got[k].context = {};
    await chrome.storage.session.set(got);
  }, st2);
  await page2.evaluate(() => { history.replaceState(null, '', '/?hls=1'); document.querySelectorAll('a[href*=imdb]').forEach((x) => x.remove()); });
  await page2.waitForTimeout(1500);
  await fresh.reload();
  await fresh.evaluate(() => { document.getElementById('findCard').open = true; });
  await fresh.fill('#ctxId', '');
  await fresh.waitForTimeout(300);
  check(await fresh.$eval('#wyzieSearch', (b) => b.disabled), 'Search is disabled without an id or title');
  await fresh.fill('#ctxId', '1418');
  check(!(await fresh.$eval('#wyzieSearch', (b) => b.disabled)), 'Search is enabled once an id is filled');
  check((await fresh.$$('#captureNetwork')).length === 0, '"Detect page subtitles" control is gone');

  // 7b) No tracks in the language: Find subtitles first; searching from the popup moves Tracks up and expands it.
  await sw.evaluate(() => chrome.storage.sync.set({ secondaryLang: 'ko' }));
  await fresh.reload();
  await fresh.waitForTimeout(400);
  const cardOrder = () => fresh.evaluate(() => [...document.querySelectorAll('main > .card')].map((c) => c.id).filter(Boolean));
  let ord = await cardOrder();
  check(ord.indexOf('findCard') < ord.indexOf('tracksCard') && (await fresh.$eval('#findCard', (d) => d.open)) && !(await fresh.$eval('#tracksCard', (d) => d.open)),
    'without tracks in the language, Find subtitles comes first and is expanded: ' + ord.join(' > '));
  await fresh.fill('#ctxId', '1418');
  await fresh.click('#wyzieSearch');
  await fresh.waitForSelector('#notice.ok', { timeout: 10000 });
  ord = await cardOrder();
  check(ord.indexOf('tracksCard') < ord.indexOf('findCard') && (await fresh.$eval('#tracksCard', (d) => d.open)),
    'after a successful popup search, Tracks moves up and expands: ' + ord.join(' > ') + ' / ' + (await fresh.textContent('#notice')));
  check((await fresh.$$eval('#tracks li', (l) => l.map((x) => x.textContent))).some((t) => /Release/.test(t)), 'search results are listed in Tracks');
  await fresh.screenshot({ path: path.join(OUT, '7-popup-results.png'), fullPage: true });
  await fresh.evaluate(() => { document.getElementById('findCard').open = true; });
  await sw.evaluate(() => chrome.storage.sync.set({ wyzieKey: '' }));
  await fresh.waitForTimeout(200);
  await fresh.screenshot({ path: path.join(OUT, '6-popup-key.png'), fullPage: true });

  await ctx.close();
  server.close();
  log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED', '— screenshots in', OUT);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
