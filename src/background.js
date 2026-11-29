/*
 * Service worker: per-tab subtitle track registry, remote subtitle loading (CORS-free),
 * Wyzie Subs search, machine translation and optional embedded-player support.
 */
importScripts('shared/subtitles.js', 'shared/settings.js');

const VDS = self.VDS;
const MAX_TRACKS = 200;
const MAX_CUE_TRACKS = 20;
const EMBED_SCRIPT_IDS = ['vds-embed-main', 'vds-embed-iso'];

// ---------------------------------------------------------------------------
// Per-tab state (persisted in storage.session so it survives worker restarts)
// ---------------------------------------------------------------------------

const memTabs = new Map(); // tabId -> state
const memCues = new Map(); // `${tabId}:${trackId}` -> cues
const locks = new Map();

function emptyTab() {
  return { tracks: [], context: {}, offset: 0, secondaryId: null, primaryId: null, pageUrl: '' };
}

async function getTab(tabId) {
  if (memTabs.has(tabId)) return memTabs.get(tabId);
  const key = 'tab:' + tabId;
  const got = await chrome.storage.session.get(key);
  const st = Object.assign(emptyTab(), got[key] || {});
  memTabs.set(tabId, st);
  return st;
}

async function saveTab(tabId, st) {
  memTabs.set(tabId, st);
  await chrome.storage.session.set({ ['tab:' + tabId]: st }).catch((e) => console.warn('[VDS] session save', e));
}

/** Serialises read-modify-write updates per tab. */
function withTab(tabId, fn) {
  const prev = locks.get(tabId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const st = await getTab(tabId);
      const res = await fn(st);
      await saveTab(tabId, st);
      return res;
    });
  locks.set(tabId, next);
  return next;
}

async function getCues(tabId, trackId) {
  const k = tabId + ':' + trackId;
  if (memCues.has(k)) return memCues.get(k);
  const sk = 'cues:' + k;
  const got = await chrome.storage.session.get(sk);
  if (got[sk]) {
    memCues.set(k, got[sk]);
    return got[sk];
  }
  return null;
}

async function putCues(tabId, trackId, cues) {
  const k = tabId + ':' + trackId;
  memCues.set(k, cues);
  try {
    await chrome.storage.session.set({ ['cues:' + k]: cues });
  } catch (e) {
    console.warn('[VDS] could not persist cues (quota?)', e);
  }
}

async function dropCues(tabId, trackIds) {
  const keys = trackIds.map((id) => 'cues:' + tabId + ':' + id);
  trackIds.forEach((id) => memCues.delete(tabId + ':' + id));
  if (keys.length) await chrome.storage.session.remove(keys).catch(() => {});
}

async function resetTab(tabId, pageUrl) {
  await withTab(tabId, async (st) => {
    // Keep tracks captured in the last moments: they likely belong to the new page already.
    const cutoff = Date.now() - 2500;
    const keep = st.tracks.filter((t) => t.ts > cutoff && t.source !== 'file');
    await dropCues(tabId, st.tracks.filter((t) => !keep.includes(t)).map((t) => t.id));
    Object.assign(st, emptyTab(), { tracks: keep, pageUrl: pageUrl || '' });
  });
}

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function trackKey(t) {
  if (t.url) return 'u:' + t.url;
  const sample = (t.cues || []).slice(0, 25).map((c) => c.text).join('|');
  return 'h:' + hashString(sample + ':' + (t.cues || []).length);
}

/** Public, cue-less view of the tab for UIs. */
function publicState(st, settings) {
  return {
    tracks: st.tracks,
    context: st.context,
    offset: st.offset,
    secondaryId: st.secondaryId,
    primaryId: st.primaryId,
    resolved: resolveSelection(st, settings),
  };
}

/** Decides which track is shown as secondary / used as primary given settings + user picks. */
function resolveSelection(st, settings) {
  const tracks = st.tracks;
  const byId = (id) => tracks.find((t) => t.id === id);
  const rank = (t) => (t.hasCues ? 3 : t.source === 'hls' ? 2 : 1);
  const newestFirst = [...tracks].sort((a, b) => b.ts - a.ts);

  let primary = st.primaryId && byId(st.primaryId);
  if (!primary) {
    primary =
      newestFirst.find((t) => t.hasCues && t.source !== 'file' && t.source !== 'wyzie' && !VDS.sameLang(t.lang, settings.secondaryLang)) ||
      newestFirst.find((t) => t.hasCues && t.source !== 'file' && t.source !== 'wyzie') ||
      null;
  }

  let secondary = null;
  let mode = 'off';
  if (settings.enabled && settings.mode !== 'off') {
    const picked = st.secondaryId && st.secondaryId !== 'translate' && byId(st.secondaryId);
    if (picked) {
      secondary = picked;
      mode = 'track';
    } else if (st.secondaryId === 'translate' || settings.mode === 'translate') {
      mode = 'translate';
    } else {
      const candidates = newestFirst
        .filter((t) => VDS.sameLang(t.lang, settings.secondaryLang) && (!primary || t.id !== primary.id))
        .sort((a, b) => rank(b) - rank(a) || b.ts - a.ts);
      if (candidates.length) {
        secondary = candidates[0];
        mode = 'track';
      } else if (settings.mode === 'auto') {
        mode = 'translate';
      }
    }
  }
  return {
    mode,
    secondaryId: secondary ? secondary.id : null,
    primaryId: primary ? primary.id : null,
    targetLang: settings.secondaryLang,
  };
}

async function broadcast(tabId) {
  const [st, settings] = await Promise.all([getTab(tabId), VDS.getSettings()]);
  const state = publicState(st, settings);
  chrome.tabs.sendMessage(tabId, { type: 'vds:state', state }).catch(() => {});
  chrome.runtime.sendMessage({ type: 'vds:state', tabId, state }).catch(() => {});
}

const broadcastTimers = new Map();
function scheduleBroadcast(tabId) {
  clearTimeout(broadcastTimers.get(tabId));
  broadcastTimers.set(tabId, setTimeout(() => broadcast(tabId), 120));
}

async function addTracks(tabId, incoming) {
  const changed = await withTab(tabId, async (st) => {
    let changed = false;
    for (const t of incoming) {
      if (!t || (!t.url && !(t.cues && t.cues.length))) continue;
      const key = trackKey(t);
      let existing = st.tracks.find((x) => x.key === key);
      if (!existing && t.cues && t.cues.length) {
        // Same subtitle content fetched from a different URL? Treat as the same track.
        const hk = 'h:' + hashString(t.cues.slice(0, 25).map((c) => c.text).join('|') + ':' + t.cues.length);
        existing = st.tracks.find((x) => x.contentKey === hk);
      }
      const lang = VDS.normalizeLang(t.lang) || VDS.normalizeLang(t.label) || '';
      if (existing) {
        if (!existing.lang && lang) { existing.lang = lang; changed = true; }
        if ((!existing.label || existing.labelIsGuess) && t.label && !t.labelIsGuess) {
          existing.label = t.label;
          existing.labelIsGuess = false;
          changed = true;
        }
        if (t.cues && t.cues.length && (!existing.hasCues || (t.replaceCues && t.cues.length > existing.count))) {
          await putCues(tabId, existing.id, t.cues);
          existing.hasCues = true;
          existing.count = t.cues.length;
          existing.contentKey = 'h:' + hashString(t.cues.slice(0, 25).map((c) => c.text).join('|') + ':' + t.cues.length);
          existing.ts = Date.now();
          changed = true;
        }
        if (t.source === 'captured' && existing.source === 'remote') {
          existing.source = 'captured'; // the site itself loaded this listed track
          changed = true;
        }
        if (t.source === 'captured' || t.source === 'file') {
          existing.ts = Date.now(); // re-fetched by the site: it's the current one again
          changed = true;
        }
        continue;
      }
      const id = hashString(key + ':' + Date.now() + Math.random()).slice(0, 8);
      const rec = {
        id,
        key,
        url: t.url || '',
        label: t.label || lang || 'Subtitles',
        labelIsGuess: !!t.labelIsGuess,
        lang,
        source: t.source || 'captured',
        format: t.format || '',
        hasCues: false,
        count: 0,
        ts: Date.now() - (t.source === 'remote' || t.source === 'wyzie' ? 1 : 0),
        extra: t.extra || null,
      };
      if (t.cues && t.cues.length) {
        await putCues(tabId, id, t.cues);
        rec.hasCues = true;
        rec.count = t.cues.length;
        rec.contentKey = 'h:' + hashString(t.cues.slice(0, 25).map((c) => c.text).join('|') + ':' + t.cues.length);
      }
      st.tracks.push(rec);
      changed = true;
    }
    // Enforce limits: keep newest.
    if (st.tracks.length > MAX_TRACKS) {
      st.tracks.sort((a, b) => b.ts - a.ts);
      const removed = st.tracks.splice(MAX_TRACKS);
      await dropCues(tabId, removed.map((t) => t.id));
    }
    const withCues = st.tracks.filter((t) => t.hasCues && t.id !== st.secondaryId).sort((a, b) => b.ts - a.ts);
    if (withCues.length > MAX_CUE_TRACKS) {
      const evict = withCues.slice(MAX_CUE_TRACKS);
      await dropCues(tabId, evict.map((t) => t.id));
      for (const t of evict) {
        if (t.url) { t.hasCues = false; } else st.tracks.splice(st.tracks.indexOf(t), 1);
      }
    }
    return changed;
  });
  if (changed) scheduleBroadcast(tabId);
}

// ---------------------------------------------------------------------------
// Network helpers
// ---------------------------------------------------------------------------

async function fetchText(url, encodingHint) {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
  const buf = await res.arrayBuffer();
  return decodeBuffer(buf, encodingHint);
}

function decodeBuffer(buf, encodingHint) {
  const bytes = new Uint8Array(buf);
  // UTF-16 BOMs
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    const enc = (encodingHint && encodingHint.toLowerCase() !== 'utf-8' && encodingHint) || 'windows-1252';
    try {
      return new TextDecoder(enc).decode(bytes);
    } catch (__) {
      return new TextDecoder('windows-1252').decode(bytes);
    }
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch (e) {
        out[idx] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** Fetches a URL from inside the tab's page, with the same access the site's own player has. */
async function fetchTextViaTab(tabId, url) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [url],
    func: async (u) => {
      try {
        const r = await fetch(u, { credentials: 'same-origin' });
        if (!r.ok) return { error: 'HTTP ' + r.status };
        return { text: await r.text() };
      } catch (e) {
        return { error: String((e && e.message) || e) };
      }
    },
  });
  const out = res && res.result;
  if (!out || out.error) throw new Error((out && out.error) || 'Could not fetch ' + url);
  return out.text;
}

/** Direct fetch first; if the host blocks the extension (CORS / no permission), fetch through the tab. */
function tabFetcher(tabId, encodingHint) {
  return async (url) => {
    try {
      return await fetchText(url, encodingHint);
    } catch (e) {
      if (tabId == null) throw e;
      return fetchTextViaTab(tabId, url);
    }
  };
}

async function loadHlsSubtitle(url, get = fetchText) {
  const playlist = await get(url);
  const segments = VDS.parseHlsSegments(playlist, url);
  if (!segments.length) return [];
  if (segments.length === 1) {
    const t = await get(segments[0]);
    return VDS.parseSubtitle(t) || [];
  }
  const texts = await mapLimit(segments.slice(0, 2000), 6, (u) => get(u));
  return VDS.joinVttSegments(texts);
}

async function loadTrackCues(tabId, trackId) {
  const cached = await getCues(tabId, trackId);
  if (cached) return cached;
  const st = await getTab(tabId);
  const t = st.tracks.find((x) => x.id === trackId);
  if (!t) throw new Error('Unknown track');
  if (!t.url) throw new Error('Track has no URL');
  let cues;
  const get = tabFetcher(tabId, t.extra && t.extra.encoding);
  if (t.source === 'hls') {
    cues = await loadHlsSubtitle(t.url, get);
  } else {
    const text = await get(t.url);
    if (VDS.detectFormat(text) === 'm3u8') {
      cues = await loadHlsSubtitle(t.url, get);
    } else {
      cues = VDS.parseSubtitle(text, t.format) || [];
    }
  }
  if (!cues.length) throw new Error('No cues found in subtitle file');
  await withTab(tabId, async (s) => {
    const rec = s.tracks.find((x) => x.id === trackId);
    if (rec) {
      rec.hasCues = true;
      rec.count = cues.length;
    }
  });
  await putCues(tabId, trackId, cues);
  scheduleBroadcast(tabId);
  return cues;
}

// ---------------------------------------------------------------------------
// Context rescan: reads the tab directly (works even if the content script is gone,
// e.g. after the extension was reloaded without reloading the page).
// ---------------------------------------------------------------------------

async function rescanContext(tabId) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const imdb = new Set();
      for (const a of document.querySelectorAll('a[href*="imdb.com/title/tt"]')) {
        const m = a.href.match(/imdb\.com\/title\/(tt\d{6,9})/);
        if (m) imdb.add(m[1]);
      }
      return {
        href: location.href,
        iframes: Array.from(document.querySelectorAll('iframe[src]'), (f) => f.src),
        imdb: Array.from(imdb),
      };
    },
  });
  const r = res && res.result;
  if (!r) return {};
  const ctx = {};
  for (const src of r.iframes) {
    const c = VDS.contextFromUrl(src);
    if (c.tmdb || c.imdb) Object.assign(ctx, c);
  }
  Object.assign(ctx, VDS.contextFromUrl(r.href)); // the page URL wins over embeds
  if (r.imdb.length === 1) ctx.imdb = r.imdb[0];
  await withTab(tabId, async (st) => {
    st.context = Object.assign({}, st.context, ctx);
  });
  return ctx;
}

// ---------------------------------------------------------------------------
// Wyzie Subs (https://sub.wyzie.io) – needs a free API key
// ---------------------------------------------------------------------------

/** IMDb's public title suggestions: finds an id from a title when the page didn't expose one. */
async function lookupImdbId(title, type) {
  const q = String(title || '').trim().toLowerCase();
  if (!q) return '';
  const res = await fetch('https://v3.sg.media-imdb.com/suggestion/x/' + encodeURIComponent(q) + '.json', { credentials: 'omit' });
  if (!res.ok) return '';
  const data = await res.json().catch(() => null);
  const list = ((data && data.d) || []).filter((x) => /^tt\d+$/.test(x.id || ''));
  const wantTv = type === 'tv';
  const typed = list.filter((x) => (wantTv ? /tvSeries|tvMiniSeries/.test(x.qid || '') : /movie|tvMovie/.test(x.qid || '')));
  const best = (type ? typed : list)[0] || list[0];
  return best ? best.id : '';
}

async function wyzieSearch(tabId, { id, season, episode, language, title, type }) {
  const settings = await VDS.getSettings();
  if (!settings.wyzieKey) throw new Error('Add your free Wyzie API key first.');
  if (!id && title) {
    id = await lookupImdbId(title, type).catch(() => '');
    if (id) await withTab(tabId, async (st) => { st.context = Object.assign({}, st.context, { imdb: id }); });
  }
  if (!id) throw new Error('Missing TMDB or IMDb id.');
  const u = new URL('https://sub.wyzie.io/search');
  u.searchParams.set('id', id);
  if (season) u.searchParams.set('season', season);
  if (episode) u.searchParams.set('episode', episode);
  if (language) u.searchParams.set('language', language.split('-')[0]);
  u.searchParams.set('key', settings.wyzieKey);
  const res = await fetch(u.href, { credentials: 'omit' });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body && (body.message || body.error)) || 'Wyzie error ' + res.status);
  const list = Array.isArray(body) ? body : (body && (body.subtitles || body.results || body.data)) || [];
  const tracks = list
    .filter((s) => s && s.url)
    .slice(0, 60)
    .map((s) => ({
      url: s.url,
      lang: s.language || language,
      label: [s.display || s.language, s.release || s.media || s.fileName, s.isHearingImpaired ? 'SDH' : '']
        .filter(Boolean)
        .join(' · '),
      format: (s.format || '').toLowerCase(),
      source: 'wyzie',
      extra: { encoding: s.encoding || '', provider: s.source || '' },
    }));
  // A new search replaces the results of the previous one.
  await withTab(tabId, async (st) => {
    const old = st.tracks.filter((t) => t.source === 'wyzie');
    if (!old.length) return;
    st.tracks = st.tracks.filter((t) => t.source !== 'wyzie');
    if (old.some((t) => t.id === st.secondaryId)) st.secondaryId = null;
    await dropCues(tabId, old.map((t) => t.id));
  });
  await addTracks(tabId, tracks);
  scheduleBroadcast(tabId);
  return { count: tracks.length, id };
}

// ---------------------------------------------------------------------------
// Translation (Google web endpoint; no key required)
// ---------------------------------------------------------------------------

const translateCache = new Map();
const TRANSLATE_CACHE_MAX = 8000;
let translateBackoffUntil = 0;

function cacheSet(k, v) {
  if (translateCache.size >= TRANSLATE_CACHE_MAX) {
    const first = translateCache.keys().next().value;
    translateCache.delete(first);
  }
  translateCache.set(k, v);
}

async function googleTranslate(text, target, source) {
  const base = 'https://translate.googleapis.com/translate_a/single';
  const params = new URLSearchParams({ client: 'gtx', sl: source || 'auto', tl: target, dt: 't' });
  let res;
  if (text.length > 1500) {
    res = await fetch(base + '?' + params, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'q=' + encodeURIComponent(text),
      credentials: 'omit',
    });
  } else {
    params.set('q', text);
    res = await fetch(base + '?' + params, { credentials: 'omit' });
  }
  if (res.status === 429 || res.status === 503) {
    translateBackoffUntil = Date.now() + 15000;
    throw new Error('Translation rate-limited');
  }
  if (!res.ok) throw new Error('Translate HTTP ' + res.status);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('Unexpected translate response');
  return data[0].map((seg) => (seg && seg[0]) || '').join('').trim();
}

async function translateMany(texts, target, source) {
  if (Date.now() < translateBackoffUntil) throw new Error('Translation rate-limited, retrying soon');
  return mapLimit(texts, 4, async (text) => {
    const k = target + '|' + text;
    if (translateCache.has(k)) return translateCache.get(k);
    const out = await googleTranslate(text, target, source);
    cacheSet(k, out);
    return out;
  });
}

// ---------------------------------------------------------------------------
// Embedded (third-party iframe) player support – optional <all_urls> permission
// ---------------------------------------------------------------------------

// The MAIN-world network hook is registered dynamically so "Detect page subtitles" can fully disable it.
async function syncHookScript() {
  const settings = await VDS.getSettings();
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: ['vds-hook'] }).catch(() => []);
  if (!settings.captureNetwork) {
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: ['vds-hook'] }).catch(() => {});
    return false;
  }
  // Same pages as the static content script (keeps dev/test manifests in sync automatically).
  const matches = chrome.runtime.getManifest().content_scripts[0].matches;
  const def = { id: 'vds-hook', js: ['src/page/hook.js'], matches, allFrames: true, runAt: 'document_start', world: 'MAIN' };
  if (existing.length) {
    if (JSON.stringify(existing[0].matches) === JSON.stringify(matches)) return true;
    await chrome.scripting.unregisterContentScripts({ ids: ['vds-hook'] }).catch(() => {});
  }
  await chrome.scripting.registerContentScripts([def]);
  return true;
}

async function syncScripts() {
  await syncHookScript().catch((e) => console.warn('[VDS] hook', e));
  await syncEmbedScripts().catch((e) => console.warn('[VDS] embed', e));
}

async function syncEmbedScripts() {
  const settings = await VDS.getSettings();
  const granted = await chrome.permissions.contains({ origins: ['<all_urls>'] });
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: EMBED_SCRIPT_IDS }).catch(() => []);
  const want = settings.embeddedPlayers && granted;
  if (!want) {
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) }).catch(() => {});
    return false;
  }
  if (existing.length === EMBED_SCRIPT_IDS.length) return true;
  if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) }).catch(() => {});
  const exclude = ['*://vivarium.st/*', '*://*.vivarium.st/*'];
  await chrome.scripting.registerContentScripts([
    {
      id: 'vds-embed-main',
      js: ['src/page/embed-gate.js', 'src/page/hook.js'],
      matches: ['<all_urls>'],
      excludeMatches: exclude,
      allFrames: true,
      runAt: 'document_start',
      world: 'MAIN',
    },
    {
      id: 'vds-embed-iso',
      js: ['src/shared/subtitles.js', 'src/shared/settings.js', 'src/content/content.js'],
      matches: ['<all_urls>'],
      excludeMatches: exclude,
      allFrames: true,
      runAt: 'document_start',
    },
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = msg.tabId != null ? msg.tabId : sender.tab && sender.tab.id;
  const reply = (p) => {
    Promise.resolve(p)
      .then((v) => sendResponse({ ok: true, value: v }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  };

  switch (msg && msg.type) {
    case 'vds:page-load':
      // Top frame (re)loaded or SPA-navigated to a new path.
      return reply(
        getTab(tabId).then(async (st) => {
          if (st.pageUrl !== msg.url) {
            await resetTab(tabId, msg.url);
            scheduleBroadcast(tabId);
          }
        })
      );
    case 'vds:get-state':
      return reply(Promise.all([getTab(tabId), VDS.getSettings()]).then(([st, s]) => publicState(st, s)));
    case 'vds:add-tracks':
      return reply(addTracks(tabId, msg.tracks || []));
    case 'vds:context':
      return reply(
        withTab(tabId, async (st) => {
          const before = JSON.stringify(st.context);
          st.context = Object.assign({}, st.context, msg.context || {});
          return before !== JSON.stringify(st.context);
        }).then((changed) => changed && scheduleBroadcast(tabId))
      );
    case 'vds:get-cues':
      return reply(loadTrackCues(tabId, msg.trackId));
    case 'vds:select':
      return reply(
        withTab(tabId, async (st) => {
          if ('secondaryId' in msg) st.secondaryId = msg.secondaryId || null;
          if ('primaryId' in msg) st.primaryId = msg.primaryId || null;
        }).then(() => broadcast(tabId))
      );
    case 'vds:offset':
      return reply(
        withTab(tabId, async (st) => {
          st.offset = msg.reset ? 0 : Math.round(((msg.delta ? st.offset + msg.delta : msg.value) || 0) * 1000) / 1000;
          return st.offset;
        }).then((v) => {
          broadcast(tabId);
          return v;
        })
      );
    case 'vds:remove-track':
      return reply(
        withTab(tabId, async (st) => {
          st.tracks = st.tracks.filter((t) => t.id !== msg.trackId);
          if (st.secondaryId === msg.trackId) st.secondaryId = null;
          if (st.primaryId === msg.trackId) st.primaryId = null;
          await dropCues(tabId, [msg.trackId]);
        }).then(() => broadcast(tabId))
      );
    case 'vds:add-file':
      return reply(
        (async () => {
          const cues = VDS.parseSubtitle(msg.text, (msg.name || '').split('.').pop());
          if (!cues || !cues.length) throw new Error('Could not read any subtitles from ' + (msg.name || 'file'));
          const lang = msg.lang || '';
          await addTracks(tabId, [{ cues, label: msg.name || 'Local file', lang, source: 'file' }]);
          const st = await getTab(tabId);
          const rec = [...st.tracks].sort((a, b) => b.ts - a.ts).find((t) => t.source === 'file');
          if (rec && msg.select !== false) {
            await withTab(tabId, async (s) => { s.secondaryId = rec.id; });
            await broadcast(tabId);
          }
          return { count: cues.length, id: rec && rec.id };
        })()
      );
    case 'vds:rescan':
      return reply(
        rescanContext(tabId)
          .catch(() => ({}))
          .then(() => Promise.all([getTab(tabId), VDS.getSettings()]))
          .then(([st, s]) => publicState(st, s))
      );
    case 'vds:wyzie':
      return reply(wyzieSearch(tabId, msg));
    case 'vds:translate':
      return reply(translateMany(msg.texts || [], msg.target, msg.source));
    case 'vds:sync-embed':
      return reply(syncScripts());
    default:
      return false;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  // Content scripts and the popup re-request state themselves when settings change.
  if (area === 'sync' && (changes.embeddedPlayers || changes.captureNetwork)) syncScripts();
});

chrome.permissions.onAdded.addListener(syncScripts);
chrome.permissions.onRemoved.addListener(syncScripts);
chrome.runtime.onInstalled.addListener(syncScripts);
chrome.runtime.onStartup.addListener(syncScripts);

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const st = await getTab(tabId);
  await dropCues(tabId, st.tracks.map((t) => t.id));
  memTabs.delete(tabId);
  await chrome.storage.session.remove('tab:' + tabId).catch(() => {});
});

// Also verify registrations whenever the worker starts (idempotent).
syncScripts();
