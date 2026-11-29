/*
 * Subtitle parsing + discovery helpers.
 * Shared by the background service worker, the content script and the Node tests.
 * No DOM dependencies.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.VDS = Object.assign(root.VDS || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Text helpers
  // ---------------------------------------------------------------------------

  const ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    lrm: '', rlm: '', '#39': "'",
  };

  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
      const k = e.toLowerCase();
      if (k in ENTITIES) return ENTITIES[k];
      if (k[0] === '#') {
        const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
        if (Number.isFinite(code)) {
          try { return String.fromCodePoint(code); } catch (_) { return m; }
        }
      }
      return m;
    });
  }

  /** Remove markup (HTML-ish tags, ASS override blocks) and normalise whitespace. */
  function cleanCueText(s) {
    if (!s) return '';
    return decodeEntities(
      String(s)
        .replace(/\r/g, '')
        .replace(/\{\\[^}]*\}/g, '') // ASS / SRT {\an8} overrides
        .replace(/\\N/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\h/g, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?[a-z][^>]*>/gi, '') // <i>, <font ...>, <c.yellow>, <v Bob>
        .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, '') // VTT karaoke timestamps
    )
      .split('\n')
      .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  // ---------------------------------------------------------------------------
  // Time parsing
  // ---------------------------------------------------------------------------

  /** Parses "01:02:03.456", "02:03,456", "1:02:03.45" (ASS) into seconds. */
  function parseClock(str) {
    if (str == null) return NaN;
    const s = String(str).trim().replace(',', '.');
    const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
    if (!m) return NaN;
    const h = m[1] ? parseInt(m[1], 10) : 0;
    const min = parseInt(m[2], 10);
    const sec = parseInt(m[3], 10);
    const frac = m[4] ? parseFloat('0.' + m[4]) : 0;
    return h * 3600 + min * 60 + sec + frac;
  }

  /** TTML times: clock ("00:00:01.000", "00:00:01:12" frames), offsets ("1.5s", "1500ms", "15000000t"). */
  function parseTtmlTime(str, tickRate, frameRate) {
    if (!str) return NaN;
    const s = String(str).trim();
    let m = s.match(/^([\d.]+)(h|m|s|ms|f|t)$/);
    if (m) {
      const v = parseFloat(m[1]);
      switch (m[2]) {
        case 'h': return v * 3600;
        case 'm': return v * 60;
        case 's': return v;
        case 'ms': return v / 1000;
        case 'f': return v / (frameRate || 30);
        case 't': return v / (tickRate || 10000000);
      }
    }
    m = s.match(/^(\d+):(\d{2}):(\d{2}):(\d+(?:\.\d+)?)$/); // frames
    if (m) return +m[1] * 3600 + +m[2] * 60 + +m[3] + parseFloat(m[4]) / (frameRate || 30);
    return parseClock(s);
  }

  // ---------------------------------------------------------------------------
  // Format sniffing
  // ---------------------------------------------------------------------------

  function stripBom(t) {
    return t && t.charCodeAt(0) === 0xfeff ? t.slice(1) : t;
  }

  const SRT_TIME_RE = /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/;
  const VTT_TIME_RE = /(?:\d+:)?\d{2}:\d{2}\.\d{1,3}\s*-->\s*(?:\d+:)?\d{2}:\d{2}\.\d{1,3}/;

  /** Returns 'vtt' | 'srt' | 'ass' | 'ttml' | 'm3u8' | null */
  function detectFormat(text) {
    if (typeof text !== 'string') return null;
    const t = stripBom(text).trimStart();
    const head = t.slice(0, 4096);
    if (/^WEBVTT/.test(head)) return 'vtt';
    if (/^#EXTM3U/.test(head)) return 'm3u8';
    if (/^\[Script Info\]/i.test(head) || (/\[Events\]/i.test(head) && /^Dialogue:/m.test(t))) return 'ass';
    if (/<tt[\s>]/i.test(head) && /<p[\s>]/i.test(t)) return 'ttml';
    if (/^\s*\d+\s*\r?\n/.test(head) && SRT_TIME_RE.test(head)) return 'srt';
    if (SRT_TIME_RE.test(head) && !/^[{[<]/.test(head)) return 'srt';
    if (VTT_TIME_RE.test(head) && !/^[{[<]/.test(head)) return 'vtt';
    return null;
  }

  // ---------------------------------------------------------------------------
  // Parsers. All return [{ start, end, text }] sorted by start, seconds.
  // ---------------------------------------------------------------------------

  function finalize(cues) {
    const out = cues
      .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    // Merge exact duplicates (common in HLS segment boundaries).
    const merged = [];
    for (const c of out) {
      const prev = merged[merged.length - 1];
      if (prev && prev.text === c.text && Math.abs(prev.start - c.start) < 0.01) {
        prev.end = Math.max(prev.end, c.end);
        continue;
      }
      if (prev && prev.text === c.text && c.start - prev.end < 0.05) {
        prev.end = Math.max(prev.end, c.end); // continuation split across segments
        continue;
      }
      merged.push(c);
    }
    return merged;
  }

  function parseVtt(text, opts) {
    const offset = (opts && opts.offset) || 0;
    const lines = stripBom(text).replace(/\r\n?/g, '\n').split('\n');
    const cues = [];
    let i = 0;
    // Skip header block.
    while (i < lines.length && lines[i].trim() !== '') i++;
    while (i < lines.length) {
      while (i < lines.length && lines[i].trim() === '') i++;
      if (i >= lines.length) break;
      // NOTE / STYLE / REGION blocks
      if (/^(NOTE|STYLE|REGION)\b/.test(lines[i])) {
        while (i < lines.length && lines[i].trim() !== '') i++;
        continue;
      }
      let timing = lines[i];
      if (timing.indexOf('-->') === -1) {
        i++; // cue identifier
        timing = lines[i] || '';
      }
      const m = timing.match(/((?:\d+:)?\d{1,2}:\d{2}[.,]\d+)\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d+)/);
      if (!m) {
        while (i < lines.length && lines[i].trim() !== '') i++;
        continue;
      }
      i++;
      const body = [];
      while (i < lines.length && lines[i].trim() !== '') body.push(lines[i++]);
      cues.push({
        start: parseClock(m[1]) + offset,
        end: parseClock(m[2]) + offset,
        text: cleanCueText(body.join('\n')),
      });
    }
    return finalize(cues);
  }

  function parseSrt(text) {
    const blocks = stripBom(text).replace(/\r\n?/g, '\n').split(/\n\s*\n/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split('\n').filter((l, idx) => idx > 0 || l.trim() !== '');
      const ti = lines.findIndex((l) => l.indexOf('-->') !== -1);
      if (ti === -1) continue;
      const m = lines[ti].match(/(\d{1,2}:\d{2}:\d{2}(?:[,.]\d+)?)\s*-->\s*(\d{1,2}:\d{2}:\d{2}(?:[,.]\d+)?)/);
      if (!m) continue;
      cues.push({
        start: parseClock(m[1]),
        end: parseClock(m[2]),
        text: cleanCueText(lines.slice(ti + 1).join('\n')),
      });
    }
    return finalize(cues);
  }

  function parseAss(text) {
    const lines = stripBom(text).replace(/\r\n?/g, '\n').split('\n');
    let inEvents = false;
    let format = null;
    const cues = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (/^\[.*\]$/.test(line)) {
        inEvents = /^\[events\]$/i.test(line);
        continue;
      }
      if (!inEvents) continue;
      if (/^Format:/i.test(line)) {
        format = line.slice(7).split(',').map((s) => s.trim().toLowerCase());
        continue;
      }
      if (!/^Dialogue:/i.test(line)) continue;
      const fmt = format || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
      const body = line.slice(line.indexOf(':') + 1);
      const parts = [];
      let rest = body;
      for (let k = 0; k < fmt.length - 1; k++) {
        const idx = rest.indexOf(',');
        if (idx === -1) break;
        parts.push(rest.slice(0, idx).trim());
        rest = rest.slice(idx + 1);
      }
      parts.push(rest);
      const get = (name) => parts[fmt.indexOf(name)];
      // Skip drawing commands / signs-only lines.
      const rawText = get('text') || '';
      if (/\{[^}]*\\p[1-9]/.test(rawText)) continue;
      cues.push({ start: parseClock(get('start')), end: parseClock(get('end')), text: cleanCueText(rawText) });
    }
    // ASS often has the same line duplicated across layers / styles; finalize merges those.
    return finalize(cues);
  }

  function parseTtml(text) {
    const tickRate = parseFloat((text.match(/ttp:tickRate="(\d+)"/) || [])[1]) || 10000000;
    const frameRate = parseFloat((text.match(/ttp:frameRate="(\d+)"/) || [])[1]) || 30;
    const cues = [];
    const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = re.exec(text))) {
      const attrs = m[1];
      const begin = (attrs.match(/\bbegin="([^"]+)"/) || [])[1];
      const end = (attrs.match(/\bend="([^"]+)"/) || [])[1];
      const dur = (attrs.match(/\bdur="([^"]+)"/) || [])[1];
      const start = parseTtmlTime(begin, tickRate, frameRate);
      const stop = end ? parseTtmlTime(end, tickRate, frameRate) : start + parseTtmlTime(dur, tickRate, frameRate);
      cues.push({ start, end: stop, text: cleanCueText(m[2]) });
    }
    return finalize(cues);
  }

  /** Parses any supported text subtitle format. Returns null when the text isn't a subtitle. */
  function parseSubtitle(text, hint) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const fmt = detectFormat(text) || hint;
    switch (fmt) {
      case 'vtt': return parseVtt(text);
      case 'srt': return parseSrt(text);
      case 'ass': case 'ssa': return parseAss(text);
      case 'ttml': case 'dfxp': case 'xml': return parseTtml(text);
      default: return null;
    }
  }

  // ---------------------------------------------------------------------------
  // HLS helpers
  // ---------------------------------------------------------------------------

  function resolveUrl(u, base) {
    try { return new URL(u, base).href; } catch (_) { return u; }
  }

  function parseM3uAttrs(s) {
    const out = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
    let m;
    while ((m = re.exec(s))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
    return out;
  }

  /** From a master playlist, returns subtitle renditions [{ name, lang, url }]. */
  function parseHlsSubtitleRenditions(text, baseUrl) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('#EXT-X-MEDIA:')) continue;
      const a = parseM3uAttrs(line.slice(13));
      if ((a.TYPE || '').toUpperCase() !== 'SUBTITLES' || !a.URI) continue;
      out.push({ name: a.NAME || a.LANGUAGE || 'Subtitles', lang: a.LANGUAGE || '', url: resolveUrl(a.URI, baseUrl) });
    }
    return out;
  }

  /** From a media playlist, returns the segment URLs. */
  function parseHlsSegments(text, baseUrl) {
    return text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => resolveUrl(l, baseUrl));
  }

  /** Seconds offset described by a WebVTT X-TIMESTAMP-MAP header (MPEGTS/90k - LOCAL). */
  function vttTimestampMapOffset(text) {
    const m = text.match(/X-TIMESTAMP-MAP=([^\n\r]+)/);
    if (!m) return 0;
    const mpeg = (m[1].match(/MPEGTS:(\d+)/) || [])[1];
    const local = (m[1].match(/LOCAL:([\d:.]+)/) || [])[1];
    return (mpeg ? parseInt(mpeg, 10) / 90000 : 0) - (local ? parseClock(local) : 0);
  }

  /** Joins WebVTT HLS segments into one cue list, normalising per-segment timestamp maps. */
  function joinVttSegments(segmentTexts) {
    let base = null;
    let cues = [];
    for (const t of segmentTexts) {
      if (typeof t !== 'string') continue;
      const off = vttTimestampMapOffset(t);
      if (base === null) base = off;
      cues = cues.concat(parseVtt(t, { offset: off - base }));
    }
    return finalize(cues);
  }

  // ---------------------------------------------------------------------------
  // Discovering subtitle track lists inside arbitrary JSON API responses.
  // ---------------------------------------------------------------------------

  const URL_KEYS = ['url', 'file', 'src', 'link', 'href', 'download', 'downloadUrl', 'download_url', 'path', 'subtitle', 'uri'];
  const LANG_KEYS = ['language', 'lang', 'languageCode', 'language_code', 'srclang', 'iso', 'iso639', 'code', 'locale'];
  const LABEL_KEYS = ['label', 'display', 'languageName', 'language_name', 'name', 'title', 'release', 'fileName', 'filename'];
  const SUB_EXT_RE = /\.(vtt|srt|ass|ssa|ttml|dfxp)(\?|#|$)/i;
  const SUB_FMT_RE = /^(vtt|webvtt|srt|subrip|ass|ssa|ttml|dfxp)$/i;

  function firstString(obj, keys) {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  }

  /**
   * Walks a JSON value and returns subtitle-like entries [{ url, lang, label, format }].
   * Heuristic: an object with a URL-ish field and a language/label field, in a subtitle-ish context.
   */
  function findSubtitleEntries(json, baseUrl) {
    const out = [];
    const seen = new Set();
    let visited = 0;
    (function walk(node, path, depth) {
      if (!node || typeof node !== 'object' || depth > 8 || visited > 20000) return;
      visited++;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, path, depth + 1);
        return;
      }
      const url = firstString(node, URL_KEYS);
      if (url && (/^(https?:)?\/\//.test(url) || url.startsWith('/') || url.startsWith('blob:') === false && SUB_EXT_RE.test(url))) {
        const lang = firstString(node, LANG_KEYS);
        const label = firstString(node, LABEL_KEYS);
        const format = firstString(node, ['format', 'type', 'ext', 'extension', 'mime']);
        const kind = firstString(node, ['kind']);
        const subtitleish =
          SUB_EXT_RE.test(url) ||
          SUB_FMT_RE.test(format) ||
          /^(subtitles|captions)$/i.test(kind) ||
          /sub|caption|track/i.test(path) ||
          /\/sub(title)?s?\b|subtitle|caption/i.test(url);
        const imageish = /\.(png|jpe?g|webp|gif|svg|mp4|m3u8|mpd|ts|m4s)(\?|#|$)/i.test(url);
        if (subtitleish && !imageish && (lang || label)) {
          const abs = resolveUrl(url, baseUrl);
          if (!seen.has(abs)) {
            seen.add(abs);
            out.push({ url: abs, lang, label: label || lang, format: format.toLowerCase() });
          }
        }
      }
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (v && typeof v === 'object') walk(v, path + '.' + k, depth + 1);
      }
    })(json, '', 0);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Languages
  // ---------------------------------------------------------------------------

  const LANG_NAMES = {
    english: 'en', vietnamese: 'vi', 'tiếng việt': 'vi', spanish: 'es', 'español': 'es', french: 'fr', 'français': 'fr',
    german: 'de', deutsch: 'de', italian: 'it', portuguese: 'pt', 'portuguese (br)': 'pt-BR', 'portuguese (brazil)': 'pt-BR',
    'brazilian portuguese': 'pt-BR', 'português': 'pt', russian: 'ru', japanese: 'ja', '日本語': 'ja', korean: 'ko', '한국어': 'ko',
    chinese: 'zh', 'chinese (simplified)': 'zh-CN', 'chinese (traditional)': 'zh-TW', 'simplified chinese': 'zh-CN',
    'traditional chinese': 'zh-TW', '中文': 'zh', arabic: 'ar', hindi: 'hi', thai: 'th', indonesian: 'id', malay: 'ms',
    turkish: 'tr', dutch: 'nl', polish: 'pl', swedish: 'sv', norwegian: 'no', danish: 'da', finnish: 'fi', greek: 'el',
    hebrew: 'he', czech: 'cs', hungarian: 'hu', romanian: 'ro', ukrainian: 'uk', persian: 'fa', farsi: 'fa', bengali: 'bn',
    tagalog: 'tl', filipino: 'fil', bulgarian: 'bg', croatian: 'hr', serbian: 'sr', slovak: 'sk', slovenian: 'sl',
    estonian: 'et', latvian: 'lv', lithuanian: 'lt', catalan: 'ca', basque: 'eu', galician: 'gl', urdu: 'ur', tamil: 'ta',
    telugu: 'te', malayalam: 'ml', icelandic: 'is', albanian: 'sq', macedonian: 'mk', bosnian: 'bs', khmer: 'km', lao: 'lo',
    burmese: 'my', mongolian: 'mn', nepali: 'ne', sinhala: 'si', swahili: 'sw', afrikaans: 'af',
  };

  const ISO3 = {
    eng: 'en', vie: 'vi', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', por: 'pt', pob: 'pt-BR', rus: 'ru',
    jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', ara: 'ar', hin: 'hi', tha: 'th', ind: 'id', may: 'ms', msa: 'ms', tur: 'tr',
    dut: 'nl', nld: 'nl', pol: 'pl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', gre: 'el', ell: 'el', heb: 'he', cze: 'cs',
    ces: 'cs', hun: 'hu', rum: 'ro', ron: 'ro', ukr: 'uk', per: 'fa', fas: 'fa', ben: 'bn', tgl: 'tl', bul: 'bg', hrv: 'hr',
    srp: 'sr', slo: 'sk', slk: 'sk', slv: 'sl', est: 'et', lav: 'lv', lit: 'lt', cat: 'ca',
  };

  /** Best-effort normalisation of "English", "eng", "en-US", "pt_BR" … into a BCP-47-ish code. */
  function normalizeLang(input) {
    if (!input) return '';
    let s = String(input).trim();
    const lower = s.toLowerCase();
    if (LANG_NAMES[lower]) return LANG_NAMES[lower];
    // "English [CC]", "English - SDH", "Vietnamese 2"
    const word = lower.replace(/[\[(].*$/, '').replace(/[-_:|].*$/, '').replace(/\d+/g, '').trim();
    if (LANG_NAMES[word]) return LANG_NAMES[word];
    s = s.replace('_', '-');
    const m = s.match(/^([a-zA-Z]{2,3})(?:-([a-zA-Z]{2,4}))?$/);
    if (m) {
      let base = m[1].toLowerCase();
      if (base.length === 3) base = ISO3[base] || base;
      if (base === 'pt-br') return 'pt-BR';
      if (!m[2]) return base;
      const region = m[2].length === 2 ? m[2].toUpperCase() : m[2][0].toUpperCase() + m[2].slice(1).toLowerCase();
      return base + '-' + region;
    }
    return '';
  }

  /** True when two language codes refer to the same base language. */
  function sameLang(a, b) {
    const x = normalizeLang(a);
    const y = normalizeLang(b);
    if (!x || !y) return false;
    return x.split('-')[0] === y.split('-')[0];
  }

  // ---------------------------------------------------------------------------
  // Cue lookup
  // ---------------------------------------------------------------------------

  /** Binary search for the cues active at time t. Returns array (may be empty). */
  function cuesAt(cues, t) {
    if (!cues || !cues.length) return [];
    let lo = 0;
    let hi = cues.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    const out = [];
    // Overlapping cues: scan back a little.
    for (let i = idx; i >= 0 && i > idx - 8; i--) {
      if (cues[i].start <= t && cues[i].end > t) out.unshift(cues[i]);
    }
    return out;
  }

  /** Index of the first cue starting at/after t (for look-ahead translation). */
  function indexAfter(cues, t) {
    let lo = 0;
    let hi = cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function normalizeForMatch(s) {
    return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // ---------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------

  function srtTime(sec) {
    const ms = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const pad = (n, w) => String(n).padStart(w, '0');
    return pad(h, 2) + ':' + pad(m, 2) + ':' + pad(s, 2) + ',' + pad(ms % 1000, 3);
  }

  /** Serialises cues as SubRip (.srt), the format players accept most widely. */
  function toSrt(cues) {
    return (cues || [])
      .filter((c) => c && c.text)
      .map((c, i) => i + 1 + '\n' + srtTime(c.start) + ' --> ' + srtTime(c.end) + '\n' + c.text)
      .join('\n\n') + '\n';
  }

  /** File name for a downloaded track: "<label>.<lang>.srt", without characters filesystems reject. */
  function subtitleFileName(label, lang) {
    let base = String(label || 'subtitles')
      .replace(/\.(srt|vtt|ass|ssa|ttml|dfxp|txt)$/i, '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s*·\s*/g, ' - ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'subtitles';
    const code = normalizeLang(lang);
    if (code && !new RegExp('[._ -]' + code.replace('-', '[-_]?') + '$', 'i').test(base)) base += '.' + code;
    return base + '.srt';
  }

  // ---------------------------------------------------------------------------
  // Context (TMDB / IMDb / season / episode) sniffing from URLs.
  // ---------------------------------------------------------------------------

  function contextFromUrl(href) {
    const ctx = {};
    let u;
    try { u = new URL(href); } catch (_) { return ctx; }
    const q = u.searchParams;
    const pick = (...names) => {
      for (const n of names) {
        const v = q.get(n);
        if (v) return v;
      }
      return '';
    };
    const full = u.href;
    let m;
    if ((m = full.match(/themoviedb\.org\/3\/(movie|tv)\/(\d+)(?:\/season\/(\d+)(?:\/episode\/(\d+))?)?/))) {
      ctx.type = m[1];
      ctx.tmdb = m[2];
      if (m[3]) ctx.season = m[3];
      if (m[4]) ctx.episode = m[4];
    }
    const tm = pick('tmdb', 'tmdbId', 'tmdb_id', 'tmdbid');
    if (tm && /^\d+$/.test(tm)) ctx.tmdb = tm;
    const im = pick('imdb', 'imdbId', 'imdb_id', 'imdbid');
    if (im && /^tt\d+$/.test(im)) ctx.imdb = im;
    if ((m = full.match(/\b(tt\d{6,9})\b/))) ctx.imdb = ctx.imdb || m[1];
    if (/sub\.wyzie\.(ru|io)\/search/.test(full)) {
      const id = q.get('id');
      if (id && /^\d+$/.test(id)) ctx.tmdb = id;
      if (id && /^tt\d+$/.test(id)) ctx.imdb = id;
    }
    const s = pick('season', 's', 'se');
    const e = pick('episode', 'e', 'ep');
    if (/^\d+$/.test(s)) ctx.season = s;
    if (/^\d+$/.test(e)) ctx.episode = e;
    // Path patterns: /movie/550, /tv/1399/1/2, /watch/tv/1399/s1/e2, /tv/1399?season=1&episode=2
    if ((m = u.pathname.match(/\/(movie|movies|film)s?\/(?:[a-z0-9-]*-)?(\d+)(?:\/|$|-)/i))) {
      ctx.type = 'movie';
      ctx.tmdb = ctx.tmdb || m[2];
    } else if ((m = u.pathname.match(/\/(tv|show|shows|series|anime)\/(?:[a-z0-9-]*-)?(\d+)(?:\/s?(\d+))?(?:\/e?(\d+))?/i))) {
      ctx.type = 'tv';
      ctx.tmdb = ctx.tmdb || m[2];
      if (m[3]) ctx.season = ctx.season || m[3];
      if (m[4]) ctx.episode = ctx.episode || m[4];
    }
    // vivarium.st style: /s/<slug>-<tmdbId> (series), /m/<slug>-<tmdbId> (movies)
    if (!ctx.tmdb && (m = u.pathname.match(/^\/(s|m|t)\/([a-z0-9-]*?)-?(\d+)\/?$/i))) {
      ctx.type = m[1].toLowerCase() === 'm' ? 'movie' : 'tv';
      ctx.tmdb = m[3];
      if (m[2]) ctx.title = m[2].replace(/-+/g, ' ').trim();
    }
    if (!ctx.season && (m = u.pathname.match(/\/s(\d{1,2})e(\d{1,3})\b/i))) {
      ctx.season = m[1];
      ctx.episode = m[2];
    }
    return ctx;
  }

  return {
    cleanCueText,
    decodeEntities,
    parseClock,
    detectFormat,
    parseVtt,
    parseSrt,
    parseAss,
    parseTtml,
    parseSubtitle,
    parseHlsSubtitleRenditions,
    parseHlsSegments,
    vttTimestampMapOffset,
    joinVttSegments,
    findSubtitleEntries,
    normalizeLang,
    sameLang,
    cuesAt,
    indexAfter,
    normalizeForMatch,
    contextFromUrl,
    toSrt,
    subtitleFileName,
    resolveUrl,
  };
});
