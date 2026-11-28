/*
 * Runs in the page's MAIN world at document_start.
 * Observes fetch / XHR responses and forwards anything that looks like a subtitle file,
 * an HLS master playlist or a JSON subtitle list to the isolated content script via postMessage.
 * It never modifies requests or responses.
 */
(() => {
  'use strict';
  if (window.__vdsHooked) return;
  try {
    Object.defineProperty(window, '__vdsHooked', { value: true, enumerable: false });
  } catch (_) {
    return;
  }

  const TAG = '__vivarium_dual_subs__';
  const MAX_BYTES = 6 * 1024 * 1024;
  const SKIP_URL = /\.(mp4|m4s|m4v|m4a|ts|aac|mp3|webm|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|css|js|mjs|wasm|map)(\?|#|$)/i;
  const SUB_URL = /\.(vtt|srt|ass|ssa|ttml|dfxp|m3u8)(\?|#|$)|subtitle|caption|\/subs?\b|wyzie|opensubtitles/i;
  const CONTEXT_URL = /themoviedb\.org\/3\/(movie|tv)\/\d+|[?&](tmdb|tmdbId|tmdb_id|imdb|imdbId|imdb_id)=|sub\.wyzie\.|\btt\d{6,9}\b/i;
  const TEXT_CT = /text\/(vtt|plain|x-ssa|x-ass|srt|xml)|application\/(x-subrip|ttml\+xml|xml|json|vnd\.apple\.mpegurl|x-mpegurl)|audio\/mpegurl|subrip|vtt/i;

  const post = (msg) => {
    try {
      window.postMessage(Object.assign({ [TAG]: true }, msg), '*');
    } catch (_) {
      /* non-cloneable – ignore */
    }
  };

  const absolute = (u) => {
    try {
      return new URL(u, location.href).href;
    } catch (_) {
      return String(u || '');
    }
  };

  function shouldInspect(url, contentType, length) {
    if (!url || url.startsWith('data:')) return false;
    if (length && length > MAX_BYTES) return false;
    const ct = (contentType || '').toLowerCase();
    if (/^(video|audio\/(?!mpegurl)|image|font)\//.test(ct)) return false;
    if (SKIP_URL.test(url) && !SUB_URL.test(url.replace(SKIP_URL, ''))) return false;
    if (SUB_URL.test(url)) return true;
    return TEXT_CT.test(ct);
  }

  function looksInteresting(text) {
    if (!text || text.length > MAX_BYTES) return false;
    const head = text.slice(0, 2048).replace(/^﻿/, '').trimStart();
    if (/^WEBVTT/.test(head)) return true;
    if (/^#EXTM3U/.test(head)) return /TYPE=SUBTITLES/i.test(text);
    if (/^\[Script Info\]/i.test(head)) return true;
    if (/-->/.test(head) && /\d{2}:\d{2}[.,]\d{1,3}/.test(head)) return true;
    if (/<tt[\s>]/i.test(head)) return true;
    if (/^[[{]/.test(head)) return /sub|caption|track|lang/i.test(text.slice(0, 200000));
    return false;
  }

  function report(url, text, contentType) {
    if (CONTEXT_URL.test(url)) post({ type: 'context-url', url });
    if (!looksInteresting(text)) return;
    post({ type: 'response', url, contentType: contentType || '', text });
  }

  // ---- fetch -----------------------------------------------------------------
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    const wrapped = function fetch(input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const reqUrl = absolute(typeof input === 'string' ? input : input && (input.url || input.href));
        if (CONTEXT_URL.test(reqUrl)) post({ type: 'context-url', url: reqUrl });
        p.then((res) => {
          try {
            if (!res || res.type === 'opaque' || !res.ok) return;
            const url = res.url || reqUrl;
            const ct = res.headers.get('content-type');
            const len = parseInt(res.headers.get('content-length') || '0', 10);
            if (!shouldInspect(url, ct, len)) return;
            res
              .clone()
              .text()
              .then((t) => report(url, t, ct))
              .catch(() => {});
          } catch (_) {
            /* ignore */
          }
        }, () => {});
      } catch (_) {
        /* ignore */
      }
      return p;
    };
    try {
      window.fetch = wrapped;
    } catch (_) {
      /* frozen */
    }
  }

  // ---- fetch-on-behalf (used when the extension can't fetch a URL itself because of CORS) ----
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d[TAG] !== true || d.type !== 'fetch-request') return;
    const reply = (extra) => post(Object.assign({ type: 'fetch-response', id: d.id }, extra));
    try {
      (origFetch || window.fetch)
        .call(window, d.url, { credentials: 'same-origin' })
        .then((res) => {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.text();
        })
        .then((text) => reply({ text }))
        .catch((e) => reply({ error: String((e && e.message) || e) }));
    } catch (e) {
      reply({ error: String(e) });
    }
  });

  // ---- XMLHttpRequest ----------------------------------------------------------
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      try {
        this.__vdsUrl = absolute(url);
      } catch (_) {
        /* ignore */
      }
      return origOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      try {
        const xhr = this;
        if (xhr.__vdsUrl && CONTEXT_URL.test(xhr.__vdsUrl)) post({ type: 'context-url', url: xhr.__vdsUrl });
        xhr.addEventListener('load', function () {
          try {
            if (xhr.status < 200 || xhr.status >= 300) return;
            const url = xhr.responseURL || xhr.__vdsUrl;
            const ct = xhr.getResponseHeader('content-type');
            if (!shouldInspect(url, ct, 0)) return;
            const rt = xhr.responseType;
            let text = null;
            if (rt === '' || rt === 'text') text = xhr.responseText;
            else if (rt === 'json' && xhr.response) text = JSON.stringify(xhr.response);
            else if (rt === 'arraybuffer' && xhr.response && xhr.response.byteLength < MAX_BYTES) {
              text = new TextDecoder('utf-8').decode(xhr.response);
            }
            if (text) report(url, text, ct);
          } catch (_) {
            /* ignore */
          }
        });
      } catch (_) {
        /* ignore */
      }
      return origSend.apply(this, arguments);
    };
  }
})();
