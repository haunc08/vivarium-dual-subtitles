/*
 * Isolated-world content script.
 *  - receives captured responses from the MAIN-world hook and registers subtitle tracks
 *  - finds the active <video>, reads the site's own subtitle line, and renders a second line
 *  - handles keyboard shortcuts (Alt+S, Alt+[ / Alt+]) and drag-and-drop of subtitle files
 */
(() => {
  'use strict';
  if (window.__vdsContent) return;
  window.__vdsContent = true;

  const VDS = globalThis.VDS;
  const TAG = '__vivarium_dual_subs__';
  const SITE_RE = /(^|\.)vivarium\.st$/i;
  const DEV_HOSTS = ['localhost', '127.0.0.1'];
  const isTop = window === window.top;

  function frameAllowed() {
    if (SITE_RE.test(location.hostname) || DEV_HOSTS.includes(location.hostname)) return true;
    try {
      const anc = location.ancestorOrigins;
      if (anc) {
        for (let i = 0; i < anc.length; i++) {
          const h = new URL(anc[i]).hostname;
          if (SITE_RE.test(h) || DEV_HOSTS.includes(h)) return true;
        }
      }
    } catch (_) {
      /* ignore */
    }
    return false;
  }
  if (!frameAllowed()) return;

  // Elements different players use to render their own (primary) subtitle line.
  const PRIMARY_SEL = [
    '[data-cue]',
    '.jw-text-track-cue',
    '.vjs-text-track-cue',
    '.plyr__caption',
    '.art-subtitle',
    '.shaka-text-container',
    '[data-part="cue"]',
    'media-captions [part~="cue"]',
    '.vds-captions [data-part="cue"]',
    '.dplayer-subtitle',
    '.clappr-subtitle',
  ].join(',');

  let settings = Object.assign({}, VDS.DEFAULTS);
  let state = null; // public tab state from the background
  let alive = true;

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------

  function send(msg) {
    return new Promise((resolve, reject) => {
      if (!alive) return reject(new Error('extension reloaded'));
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) return reject(new Error(err.message));
          if (!res) return reject(new Error('No response'));
          if (res.ok) resolve(res.value);
          else reject(new Error(res.error));
        });
      } catch (e) {
        if (/context invalidated/i.test(String(e))) shutdown();
        reject(e);
      }
    });
  }

  function shutdown() {
    alive = false;
    try {
      overlay.destroy();
    } catch (_) {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------------------
  // Language helpers
  // ---------------------------------------------------------------------------

  const displayNames = (() => {
    try {
      return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' });
    } catch (_) {
      return null;
    }
  })();
  const enNames = (() => {
    try {
      return new Intl.DisplayNames(['en'], { type: 'language' });
    } catch (_) {
      return null;
    }
  })();

  function isKnownLang(code) {
    if (!code || !enNames) return false;
    try {
      const n = enNames.of(code);
      return !!n && n.toLowerCase() !== code.toLowerCase();
    } catch (_) {
      return false;
    }
  }

  function langName(code) {
    try {
      return (displayNames && code && displayNames.of(code)) || code;
    } catch (_) {
      return code;
    }
  }

  function detectLang(text) {
    return new Promise((resolve) => {
      try {
        if (!chrome.i18n || !chrome.i18n.detectLanguage || !text) return resolve('');
        chrome.i18n.detectLanguage(text.slice(0, 4000), (res) => {
          const best = res && res.languages && res.languages[0];
          resolve(best && best.percentage >= 40 && best.language !== 'und' ? VDS.normalizeLang(best.language) : '');
        });
      } catch (_) {
        resolve('');
      }
    });
  }

  function guessFromUrl(url) {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      return { lang: '', label: 'Subtitles' };
    }
    const q = u.searchParams;
    let lang = VDS.normalizeLang(q.get('lang') || q.get('language') || q.get('srclang') || q.get('hl') || '');
    if (lang && !isKnownLang(lang)) lang = '';
    let file = '';
    try {
      file = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    } catch (_) {
      file = u.pathname.split('/').pop() || '';
    }
    const base = file.replace(/\.(vtt|srt|ass|ssa|ttml|dfxp|txt)$/i, '');
    if (!lang) {
      const parts = base.split(/[._\-\s[\]()]+/).filter(Boolean).reverse();
      for (const p of parts.slice(0, 4)) {
        const n = VDS.normalizeLang(p);
        if (n && (p.length > 3 || isKnownLang(n)) && isKnownLang(n)) {
          lang = n;
          break;
        }
      }
    }
    const generic = !base || /^(index|subtitles?|subs?|captions?|track|file|download|\d+|[a-f0-9-]{16,})$/i.test(base);
    const label = generic ? (lang ? langName(lang) : 'Subtitles') + ' · ' + u.hostname.replace(/^www\./, '') : base;
    return { lang, label };
  }

  // ---------------------------------------------------------------------------
  // Captured responses → tracks
  // ---------------------------------------------------------------------------

  const contextCandidate = /sub|caption|wyzie|opensubtitles|stream|source|embed|watch|play|\/season\/\d+\/episode\//i;

  function pushContext(ctx) {
    if (!ctx || !Object.keys(ctx).length) return;
    send({ type: 'vds:context', context: ctx }).catch(() => {});
  }

  async function handleResponse(d) {
    const text = d.text;
    const fmt = VDS.detectFormat(text);
    if (fmt === 'm3u8') {
      const r = VDS.parseHlsSubtitleRenditions(text, d.url);
      if (r.length) {
        send({
          type: 'vds:add-tracks',
          tracks: r.map((x) => ({ url: x.url, lang: x.lang, label: x.name, source: 'hls', format: 'vtt' })),
        }).catch(() => {});
      }
      return;
    }
    if (fmt) {
      // Individual HLS WebVTT segments are handled through their playlist instead.
      if (/X-TIMESTAMP-MAP/.test(text.slice(0, 500))) return;
      const cues = VDS.parseSubtitle(text);
      if (!cues || cues.length < 2) return;
      const guess = guessFromUrl(d.url);
      const lang = guess.lang || (await detectLang(cues.slice(0, 80).map((c) => c.text).join('\n')));
      send({
        type: 'vds:add-tracks',
        tracks: [{ url: d.url, cues, lang, label: guess.label, labelIsGuess: true, source: 'captured', format: fmt }],
      }).catch(() => {});
      return;
    }
    if (/^\s*[[{]/.test(text)) {
      let json;
      try {
        json = JSON.parse(text);
      } catch (_) {
        return;
      }
      const entries = VDS.findSubtitleEntries(json, d.url);
      if (entries.length) {
        send({
          type: 'vds:add-tracks',
          tracks: entries.slice(0, 150).map((e) => ({ url: e.url, lang: e.lang, label: e.label, format: e.format, source: 'remote' })),
        }).catch(() => {});
      }
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[TAG] !== true || !alive) return;
    if (!settings.captureNetwork) return;
    if (d.type === 'context-url') {
      if (contextCandidate.test(d.url)) pushContext(VDS.contextFromUrl(d.url));
    } else if (d.type === 'response' && typeof d.text === 'string') {
      if (contextCandidate.test(d.url)) pushContext(VDS.contextFromUrl(d.url));
      handleResponse(d).catch((e) => console.debug('[VDS] capture', e));
    }
  });

  // ---------------------------------------------------------------------------
  // Page navigation (top frame) – resets the tab's track list for new media
  // ---------------------------------------------------------------------------

  function pageKey() {
    const u = new URL(location.href);
    ['t', 'time', 'start', 'progress', 'ts', 'pos', 'position'].forEach((p) => u.searchParams.delete(p));
    u.hash = '';
    return u.href;
  }

  let lastPageKey = null;
  function checkNavigation() {
    if (!isTop || !alive) return;
    const key = pageKey();
    if (key === lastPageKey) return;
    lastPageKey = key;
    secondaryCues = null;
    primaryCues = null;
    cuesCache.clear();
    send({ type: 'vds:page-load', url: key })
      .then(() => {
        pushContext(VDS.contextFromUrl(location.href));
        return refreshState();
      })
      .catch(() => {});
  }

  function scanIframesForContext() {
    if (!isTop) return;
    for (const f of document.querySelectorAll('iframe[src]')) {
      const ctx = VDS.contextFromUrl(f.src);
      if (ctx.tmdb || ctx.imdb) pushContext(ctx);
    }
    // Title pages link to IMDb ("IMDb" tab). Only trust it when the page links to a single title.
    const ids = new Set();
    for (const a of document.querySelectorAll('a[href*="imdb.com/title/tt"]')) {
      const m = a.href.match(/imdb\.com\/title\/(tt\d{6,9})/);
      if (m) ids.add(m[1]);
    }
    if (ids.size === 1) pushContext({ imdb: [...ids][0] });
  }

  // ---------------------------------------------------------------------------
  // State & cues
  // ---------------------------------------------------------------------------

  const cuesCache = new Map(); // trackId -> Promise<cues|null>
  let secondaryCues = null;
  let primaryCues = null;
  let secondaryLoadingId = null;

  // Ask the MAIN-world hook to fetch a URL with the page's own origin/CORS context.
  const pageFetches = new Map();
  let pageFetchSeq = 0;
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d[TAG] !== true || d.type !== 'fetch-response') return;
    const p = pageFetches.get(d.id);
    if (!p) return;
    pageFetches.delete(d.id);
    if (d.error) p.reject(new Error(d.error));
    else p.resolve(d.text);
  });

  function pageFetch(url) {
    return new Promise((resolve, reject) => {
      const id = 'f' + ++pageFetchSeq + '_' + Math.random().toString(36).slice(2);
      pageFetches.set(id, { resolve, reject });
      window.postMessage({ [TAG]: true, type: 'fetch-request', id, url }, '*');
      setTimeout(() => {
        if (pageFetches.delete(id)) reject(new Error('Timed out fetching ' + url));
      }, 20000);
    });
  }

  async function loadTrackViaPage(track) {
    const text = await pageFetch(track.url);
    let cues;
    if (track.source === 'hls' || VDS.detectFormat(text) === 'm3u8') {
      const segs = VDS.parseHlsSegments(text, track.url);
      const texts = [];
      for (let i = 0; i < segs.length; i += 6) {
        const chunk = await Promise.all(segs.slice(i, i + 6).map((u) => pageFetch(u).catch(() => null)));
        texts.push(...chunk);
      }
      cues = VDS.joinVttSegments(texts);
    } else {
      cues = VDS.parseSubtitle(text, track.format) || [];
    }
    if (!cues.length) throw new Error('No cues found');
    send({ type: 'vds:add-tracks', tracks: [{ url: track.url, cues, source: track.source }] }).catch(() => {});
    return cues;
  }

  function loadCues(id) {
    if (cuesCache.has(id)) return cuesCache.get(id);
    const track = state && state.tracks && state.tracks.find((t) => t.id === id);
    const p = send({ type: 'vds:get-cues', trackId: id })
      .catch((e) => {
        if (track && track.url && /^https?:/.test(track.url)) return loadTrackViaPage(track);
        throw e;
      })
      .catch((e) => {
      setTimeout(() => cuesCache.delete(id), 10000);
      if (currentVideo) overlay.toast('Couldn\'t load subtitle: ' + e.message);
      return null;
    });
    cuesCache.set(id, p);
    return p;
  }

  async function refreshState() {
    try {
      state = await send({ type: 'vds:get-state' });
      applyState();
    } catch (_) {
      /* ignore */
    }
  }

  function applyState() {
    if (!state || !currentVideo) return;
    const r = state.resolved || {};
    if (r.secondaryId) {
      if (secondaryLoadingId !== r.secondaryId) {
        secondaryLoadingId = r.secondaryId;
        secondaryCues = null;
        const id = r.secondaryId;
        loadCues(id).then((c) => {
          if (secondaryLoadingId === id) {
            secondaryCues = c;
            requestUpdate();
          }
        });
      }
    } else {
      secondaryLoadingId = null;
      secondaryCues = null;
    }
    if (r.primaryId) {
      const id = r.primaryId;
      loadCues(id).then((c) => {
        if (state && state.resolved && state.resolved.primaryId === id) primaryCues = c;
      });
    } else {
      primaryCues = null;
    }
    requestUpdate();
  }

  // ---------------------------------------------------------------------------
  // Translation
  // ---------------------------------------------------------------------------

  const translations = new Map(); // normalised text -> translation ('' when failed permanently)
  const pending = new Set();
  const queue = new Set();
  let failedUntil = 0;
  let flushTimer = null;
  let translateTarget = null;
  const recentPrimaryTexts = [];

  const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  function requestTranslation(text) {
    const k = normText(text);
    if (!k || translations.has(k) || pending.has(k) || Date.now() < failedUntil) return;
    pending.add(k);
    queue.add(k);
    if (!flushTimer) flushTimer = setTimeout(flushTranslations, 25);
  }

  async function flushTranslations() {
    flushTimer = null;
    const batch = [...queue].slice(0, 12);
    batch.forEach((k) => queue.delete(k));
    if (queue.size) flushTimer = setTimeout(flushTranslations, 60);
    if (!batch.length) return;
    const target = settings.secondaryLang;
    try {
      const out = await translateBatch(batch, target);
      if (target !== settings.secondaryLang) return;
      batch.forEach((k, i) => translations.set(k, (out && out[i]) || ''));
    } catch (e) {
      failedUntil = Date.now() + 4000;
      overlay.toast('Translation unavailable: ' + e.message);
    } finally {
      batch.forEach((k) => pending.delete(k));
      requestUpdate();
    }
  }

  // Chrome's on-device Translator API (optional)
  const chromeTranslators = new Map();
  let gestureHookInstalled = false;

  async function sourceLangGuess() {
    const prim = state && state.tracks && state.resolved && state.tracks.find((t) => t.id === state.resolved.primaryId);
    if (prim && prim.lang) return prim.lang.split('-')[0];
    const sample = recentPrimaryTexts.join('\n');
    return (sample.length > 60 && (await detectLang(sample)).split('-')[0]) || 'en';
  }

  async function getChromeTranslator(target) {
    if (!('Translator' in self)) return null;
    const source = await sourceLangGuess();
    const tgt = target.split('-')[0] === 'zh' ? target : target.split('-')[0];
    if (source === tgt.split('-')[0]) return null;
    const key = source + '>' + tgt;
    if (chromeTranslators.has(key)) return chromeTranslators.get(key);
    const opts = { sourceLanguage: source, targetLanguage: tgt };
    const avail = await self.Translator.availability(opts).catch(() => 'unavailable');
    if (avail === 'unavailable') {
      chromeTranslators.set(key, null);
      return null;
    }
    if (avail === 'available') {
      const tr = await self.Translator.create(opts).catch(() => null);
      chromeTranslators.set(key, tr);
      return tr;
    }
    // Model needs downloading: that requires a user gesture.
    if (!gestureHookInstalled) {
      gestureHookInstalled = true;
      overlay.toast('Click the page once to download the on-device translation model');
      const onGesture = () => {
        window.removeEventListener('pointerdown', onGesture, true);
        window.removeEventListener('keydown', onGesture, true);
        self.Translator.create(opts)
          .then((tr) => {
            chromeTranslators.set(key, tr);
            overlay.toast('On-device translation ready');
          })
          .catch(() => {
            gestureHookInstalled = false;
          });
      };
      window.addEventListener('pointerdown', onGesture, true);
      window.addEventListener('keydown', onGesture, true);
    }
    return null;
  }

  async function translateBatch(texts, target) {
    if (settings.translateProvider === 'chrome') {
      const tr = await getChromeTranslator(target).catch(() => null);
      if (tr) return Promise.all(texts.map((t) => tr.translate(t).catch(() => '')));
    }
    return send({ type: 'vds:translate', texts, target });
  }

  // ---------------------------------------------------------------------------
  // Video discovery
  // ---------------------------------------------------------------------------

  let currentVideo = null;

  function pickVideo() {
    let vids = Array.from(document.querySelectorAll('video'));
    const inPlayer = vids.filter((v) => v.closest('[data-player]'));
    if (inPlayer.length) vids = inPlayer;
    let best = null;
    let bestScore = 0;
    for (const v of vids) {
      const r = v.getBoundingClientRect();
      if (r.width < 160 || r.height < 90) continue;
      const visW = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
      const visH = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      let score = visW * visH;
      if (!score) continue;
      // Keep the attached video while it's merely paused, so pausing doesn't hand the overlay to another video.
      if (!v.paused || (v === currentVideo && v.played.length)) score *= 3;
      if (v.readyState >= 2) score *= 1.5;
      if (v.muted && v.loop) score *= 0.2; // background / trailer loops
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function attachVideo(v) {
    if (v === currentVideo) return;
    if (currentVideo) {
      for (const ev of VIDEO_EVENTS) currentVideo.removeEventListener(ev, requestUpdate);
    }
    currentVideo = v;
    if (v) {
      for (const ev of VIDEO_EVENTS) v.addEventListener(ev, requestUpdate);
      if (!state) refreshState();
      else applyState();
      harvestTracks();
    } else {
      overlay.hide();
    }
  }
  const VIDEO_EVENTS = ['play', 'pause', 'seeked', 'timeupdate', 'loadedmetadata', 'emptied'];

  // <track> elements and in-memory TextTracks on the video.
  const harvested = new Map(); // TextTrack -> cue count
  function harvestTracks() {
    const v = currentVideo;
    if (!v || !settings.captureNetwork) return;
    const add = [];
    for (const el of v.querySelectorAll('track[src]')) {
      if (harvested.has(el.src)) continue;
      harvested.set(el.src, 1);
      add.push({ url: el.src, lang: el.srclang, label: el.label || el.srclang, source: 'remote', format: 'vtt' });
    }
    const tts = v.textTracks;
    for (let i = 0; i < tts.length; i++) {
      const tt = tts[i];
      if (tt === overlay.nativeTrack || tt.label === 'Dual subtitles') continue;
      if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
      const n = tt.cues ? tt.cues.length : 0;
      const prev = harvested.get(tt) || 0;
      if (n < 5 || n === prev) {
        continue;
      }
      harvested.set(tt, n);
      const cues = [];
      for (let j = 0; j < n; j++) {
        const c = tt.cues[j];
        cues.push({ start: c.startTime, end: c.endTime, text: VDS.cleanCueText(c.text || '') });
      }
      add.push({
        url: 'texttrack:' + location.host + ':' + i + ':' + (tt.label || '') + ':' + (tt.language || ''),
        cues: cues.filter((c) => c.text),
        lang: tt.language,
        label: tt.label || tt.language || 'Embedded track ' + (i + 1),
        source: 'texttrack',
        replaceCues: true,
      });
    }
    if (add.length) send({ type: 'vds:add-tracks', tracks: add }).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Primary subtitle line (what the site/player currently shows)
  // ---------------------------------------------------------------------------

  function visible(el) {
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function primaryElements(v) {
    const scope = v.closest('[data-player]') || (v.parentElement && v.parentElement.parentElement) || document;
    let els = Array.from(scope.querySelectorAll(PRIMARY_SEL));
    if (!els.length && scope !== document) els = Array.from(document.querySelectorAll(PRIMARY_SEL));
    els = els.filter((e) => !overlay.host.contains(e));
    // Keep outermost matches only (avoid duplicate text from nested matches).
    return els.filter((e) => !els.some((o) => o !== e && o.contains(e)));
  }

  /** Returns { text, top (px, viewport) | null, source } for the line the site displays. */
  function primaryLine(v, t) {
    const els = primaryElements(v);
    if (els.length) {
      const texts = [];
      let top = null;
      for (const el of els) {
        if (!visible(el)) continue;
        const txt = (el.innerText || el.textContent || '').trim();
        if (!txt) continue;
        texts.push(txt);
        const r = el.getBoundingClientRect();
        // Use the first child with layout for a tighter box if the element is a full-size container.
        let rt = r.top;
        if (r.height > v.getBoundingClientRect().height * 0.5) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const rr = range.getBoundingClientRect();
          if (rr.height) rt = rr.top;
        }
        top = top === null ? rt : Math.min(top, rt);
      }
      return { text: texts.join('\n'), top, source: 'dom' };
    }
    const tts = v.textTracks;
    let showing = null;
    let hidden = null;
    for (let i = 0; i < tts.length; i++) {
      const tt = tts[i];
      if (tt === overlay.nativeTrack || tt.label === 'Dual subtitles') continue;
      if (tt.mode === 'showing') showing = showing || tt;
      else if (tt.mode === 'hidden') hidden = hidden || tt;
    }
    const tt = showing || hidden;
    if (tt && tt.activeCues) {
      const texts = [];
      for (let i = 0; i < tt.activeCues.length; i++) texts.push(VDS.cleanCueText(tt.activeCues[i].text || ''));
      return { text: texts.filter(Boolean).join('\n'), top: null, source: 'texttrack' };
    }
    if (primaryCues) {
      return { text: VDS.cuesAt(primaryCues, t).map((c) => c.text).join('\n'), top: null, source: 'track' };
    }
    return { text: '', top: null, source: 'none' };
  }

  // ---------------------------------------------------------------------------
  // Overlay renderer (shadow DOM, positioned over the video)
  // ---------------------------------------------------------------------------

  const overlay = (() => {
    const host = document.createElement('vds-dual-subtitles');
    host.setAttribute('aria-live', 'off');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; position: absolute; pointer-events: none; z-index: 2147483646;
                display: block; overflow: visible; contain: layout style; }
        .box { position: absolute; left: 4%; right: 4%; display: flex; justify-content: center;
               text-align: center; transition: opacity .12s ease; }
        .line { display: inline-block; max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere;
                font-family: var(--vds-font, system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif);
                line-height: 1.25; padding: .08em .45em; border-radius: .25em; box-decoration-break: clone;
                -webkit-box-decoration-break: clone;
                text-shadow: 0 0 .12em #000, 0 0 .12em #000, .04em .04em .1em #000, -.04em -.04em .1em #000; }
        .line:empty { display: none; }
        .toast { position: absolute; top: 5%; left: 50%; transform: translateX(-50%); opacity: 0;
                 font: 600 13px/1.3 system-ui, sans-serif; color: #fff; background: rgba(20,20,20,.85);
                 padding: 6px 12px; border-radius: 999px; transition: opacity .2s ease; white-space: nowrap;
                 max-width: 90%; overflow: hidden; text-overflow: ellipsis; }
        .toast.on { opacity: 1; }
      </style>
      <div class="box"><div class="line" dir="auto"></div></div>
      <div class="toast"></div>`;
    const box = root.querySelector('.box');
    const line = root.querySelector('.line');
    const toastEl = root.querySelector('.toast');
    let lastText = null;
    let lastGeom = '';
    let toastTimer = null;
    let lastAnchorRatio = null;
    let nativeTrack = null;
    let nativeVideo = null;
    let nativeText = null;

    function container(v) {
      const fs = document.fullscreenElement || document.webkitFullscreenElement;
      if (fs && fs !== v && fs.contains(v)) return fs;
      return v.closest('[data-player]') || v.parentElement || document.body;
    }

    function applyStyle() {
      line.style.color = settings.color;
      line.style.fontWeight = settings.bold ? '700' : '500';
      line.style.background = 'rgba(0,0,0,' + Math.max(0, Math.min(1, +settings.bgOpacity || 0)) + ')';
      lastGeom = '';
    }

    function setNative(v, text) {
      // Fallback when the <video> element itself is fullscreen: we can't overlay DOM there.
      if (!nativeTrack || nativeVideo !== v) {
        nativeVideo = v;
        nativeTrack = v.addTextTrack('subtitles', 'Dual subtitles', settings.secondaryLang);
        api.nativeTrack = nativeTrack;
      }
      nativeTrack.mode = 'showing';
      if (text === nativeText) return;
      nativeText = text;
      const cues = nativeTrack.cues ? Array.from(nativeTrack.cues) : [];
      cues.forEach((c) => nativeTrack.removeCue(c));
      if (text) {
        const c = new VTTCue(Math.max(0, v.currentTime - 0.01), v.currentTime + 3600, text);
        c.snapToLines = true;
        c.line = settings.position === 'top' ? 1 : -3;
        nativeTrack.addCue(c);
      }
    }

    function clearNative() {
      if (nativeTrack) {
        if (nativeTrack.cues) Array.from(nativeTrack.cues).forEach((c) => nativeTrack.removeCue(c));
        nativeTrack.mode = 'disabled';
        nativeText = null;
      }
    }

    function render(v, text, primaryTop) {
      const fs = document.fullscreenElement || document.webkitFullscreenElement;
      if (fs === v) {
        host.style.display = 'none';
        setNative(v, text);
        return;
      }
      clearNative();
      const parent = container(v);
      if (host.parentNode !== parent) {
        parent.appendChild(host);
        lastGeom = '';
      }
      host.style.display = 'block';

      const vr = v.getBoundingClientRect();
      const op = host.offsetParent;
      let left;
      let top;
      if (!op || op === document.body || op === document.documentElement) {
        left = vr.left + scrollX;
        top = vr.top + scrollY;
      } else {
        const pr = op.getBoundingClientRect();
        left = vr.left - pr.left - op.clientLeft + op.scrollLeft;
        top = vr.top - pr.top - op.clientTop + op.scrollTop;
      }
      // Visible picture area (object-fit: contain letterboxing)
      let picH = vr.height;
      let picTop = 0;
      if (v.videoWidth && v.videoHeight) {
        const ar = v.videoWidth / v.videoHeight;
        if (vr.width / vr.height < ar) {
          picH = vr.width / ar;
          picTop = (vr.height - picH) / 2;
        }
      }
      const fontPx = Math.round(Math.max(13, Math.min(64, picH * 0.043 * (+settings.fontScale || 1))));

      // Vertical placement
      let anchor; // css: either top or bottom (px from host top/bottom)
      const pos = settings.position;
      if (pos === 'top') {
        anchor = 'top:' + Math.round(picTop + picH * 0.05) + 'px';
      } else if (pos === 'bottom') {
        anchor = 'bottom:' + Math.round(vr.height - (picTop + picH) + picH * 0.04) + 'px';
      } else {
        if (primaryTop !== null && primaryTop !== undefined) {
          lastAnchorRatio = (primaryTop - vr.top) / vr.height;
        }
        const ratio = lastAnchorRatio !== null ? lastAnchorRatio : (picTop + picH * 0.84) / vr.height;
        const gapPx = fontPx * (+settings.gap || 0.6) * 0.5;
        anchor = 'bottom:' + Math.round(vr.height * (1 - ratio) + gapPx) + 'px';
      }

      const geom = [left, top, vr.width, vr.height, fontPx, anchor].map((x) => (typeof x === 'number' ? Math.round(x) : x)).join('|');
      if (geom !== lastGeom) {
        lastGeom = geom;
        host.style.left = Math.round(left) + 'px';
        host.style.top = Math.round(top) + 'px';
        host.style.width = Math.round(vr.width) + 'px';
        host.style.height = Math.round(vr.height) + 'px';
        box.style.fontSize = fontPx + 'px';
        box.style.top = '';
        box.style.bottom = '';
        const [prop, val] = anchor.split(':');
        box.style[prop] = val;
      }
      if (text !== lastText) {
        lastText = text;
        line.textContent = text;
        line.lang = settings.secondaryLang;
      }
    }

    function hide() {
      host.style.display = 'none';
      clearNative();
      lastText = null;
      line.textContent = '';
    }

    function toast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.add('on');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toastEl.classList.remove('on'), 1800);
      if (currentVideo && host.style.display === 'none') {
        // Make sure the toast is visible even when no subtitle is shown.
        render(currentVideo, '', null);
      }
    }

    function destroy() {
      clearNative();
      host.remove();
    }

    const api = { host, render, hide, toast, applyStyle, destroy, nativeTrack: null };
    return api;
  })();

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------

  let userHidden = false;
  let updateQueued = false;
  let lastPrimaryKey = '';
  let lastPrim = null; // { v, t, text, top } of the last non-empty primary line

  function requestUpdate() {
    if (updateQueued) return;
    updateQueued = true;
    requestAnimationFrame(() => {
      updateQueued = false;
      update();
    });
  }

  function update() {
    if (!alive) return;
    const v = currentVideo;
    if (!v || !v.isConnected) {
      overlay.hide();
      return;
    }
    const r = (state && state.resolved) || { mode: 'off' };
    if (!settings.enabled || userHidden || r.mode === 'off') {
      overlay.hide();
      return;
    }
    const t = v.currentTime;
    const offset = (state && state.offset) || 0;
    let prim = primaryLine(v, t);
    // Some players hide their own subtitle while paused. Keep the last line seen at this position so the
    // second subtitle (and a translation of it) stays on screen; after a seek, fall back to the primary track.
    if (prim.text) {
      lastPrim = { v, t, text: prim.text, top: prim.top };
    } else if (v.paused) {
      if (lastPrim && lastPrim.v === v && Math.abs(lastPrim.t - t) < 0.3) {
        prim = { text: lastPrim.text, top: lastPrim.top, source: 'held' };
      } else if (primaryCues) {
        prim = { text: VDS.cuesAt(primaryCues, t).map((c) => c.text).join('\n'), top: null, source: 'track' };
      }
    }
    let text = '';

    if (r.mode === 'track') {
      if (secondaryCues) text = VDS.cuesAt(secondaryCues, t - offset).map((c) => c.text).join('\n');
    } else if (r.mode === 'translate') {
      if (translateTarget !== settings.secondaryLang) {
        translateTarget = settings.secondaryLang;
        translations.clear();
      }
      const k = normText(prim.text);
      if (k) {
        if (k !== lastPrimaryKey) {
          lastPrimaryKey = k;
          recentPrimaryTexts.push(k);
          if (recentPrimaryTexts.length > 30) recentPrimaryTexts.shift();
        }
        if (translations.has(k)) text = translations.get(k);
        else requestTranslation(k);
      }
      // Look-ahead: pre-translate upcoming cues of the primary track.
      if (primaryCues && primaryCues.length) {
        const i = VDS.indexAfter(primaryCues, t);
        for (let j = i; j < Math.min(i + 6, primaryCues.length); j++) requestTranslation(primaryCues[j].text);
      }
    }
    // Don't repeat the line the site already shows (same language on both sides, or a no-op translation).
    if (text && prim.text && normText(text).toLowerCase() === normText(prim.text).toLowerCase()) text = '';
    overlay.render(v, text, prim.top);
  }

  let lastTick = 0;
  function loop(ts) {
    if (!alive) return;
    const v = currentVideo;
    const interval = v && !v.paused ? 50 : 250;
    if (ts - lastTick >= interval) {
      lastTick = ts;
      update();
    }
    requestAnimationFrame(loop);
  }

  // ---------------------------------------------------------------------------
  // Keyboard shortcuts & drag-and-drop
  // ---------------------------------------------------------------------------

  function isEditable(el) {
    return !!el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName));
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (!alive || !currentVideo || !e.altKey || e.ctrlKey || e.metaKey || isEditable(e.target)) return;
      const step = e.shiftKey ? 1 : 0.25;
      let handled = true;
      switch (e.code) {
        case 'KeyS':
          userHidden = !userHidden;
          overlay.toast(userHidden ? 'Dual subtitles hidden' : 'Dual subtitles shown');
          break;
        case 'BracketLeft':
        case 'BracketRight': {
          const delta = e.code === 'BracketLeft' ? -step : step;
          send({ type: 'vds:offset', delta })
            .then((v) => overlay.toast('Second subtitle offset ' + (v > 0 ? '+' : '') + v.toFixed(2) + 's'))
            .catch(() => {});
          break;
        }
        case 'Backslash':
          send({ type: 'vds:offset', reset: true }).then(() => overlay.toast('Offset reset')).catch(() => {});
          break;
        default:
          handled = false;
      }
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  const SUB_FILE_RE = /\.(srt|vtt|ass|ssa|ttml|dfxp)$/i;

  function dropTargetsPlayer(e) {
    const v = currentVideo;
    if (!v) return false;
    if (e.target && e.target.closest && e.target.closest('[class*="SubtitlePanel"]')) return false;
    const r = v.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  }

  window.addEventListener(
    'dragover',
    (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      if (!dropTargetsPlayer(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    true
  );

  window.addEventListener(
    'drop',
    (e) => {
      const files = e.dataTransfer && Array.from(e.dataTransfer.files || []).filter((f) => SUB_FILE_RE.test(f.name));
      if (!files || !files.length || !dropTargetsPlayer(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const f = files[0];
      f.text()
        .then((text) => send({ type: 'vds:add-file', name: f.name, text }))
        .then((res) => overlay.toast('Loaded ' + f.name + ' (' + res.count + ' lines)'))
        .catch((err) => overlay.toast(String(err.message || err)));
    },
    true
  );

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'vds:state') {
      state = msg.state;
      applyState();
    } else if (msg && msg.type === 'vds:toast' && currentVideo) {
      overlay.toast(msg.text);
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !alive) return;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
    overlay.applyStyle();
    refreshState();
  });

  ['fullscreenchange', 'webkitfullscreenchange', 'resize'].forEach((ev) =>
    window.addEventListener(ev, () => requestUpdate(), true)
  );
  document.addEventListener(
    'play',
    (e) => {
      if (e.target instanceof HTMLVideoElement) attachVideo(pickVideo() || e.target);
    },
    true
  );

  VDS.getSettings().then((s) => {
    settings = s;
    overlay.applyStyle();
    checkNavigation();
    if (!isTop) refreshState();
  });

  setInterval(() => {
    if (!alive) return;
    try {
      void chrome.runtime.id;
    } catch (_) {
      return shutdown();
    }
    if (!chrome.runtime || !chrome.runtime.id) return shutdown();
    checkNavigation();
    attachVideo(pickVideo());
  }, 1000);
  setInterval(() => {
    if (!alive) return;
    harvestTracks();
    scanIframesForContext();
  }, 3000);
  requestAnimationFrame(loop);
})();
