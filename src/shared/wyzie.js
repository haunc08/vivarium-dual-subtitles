/*
 * Wyzie Subs search (https://sub.wyzie.io) + IMDb title lookup.
 * Shared by the popup (which runs searches, so a slow search can't outlive the background worker)
 * and the background service worker.
 */
(function (root) {
  'use strict';

  const SEARCH_TIMEOUT_MS = 60000;

  async function fetchJson(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
      const body = await res.json().catch(() => null);
      return { res, body };
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('The subtitle search timed out. Try again in a moment.');
      throw new Error('Could not reach the subtitle service (' + ((e && e.message) || e) + ').');
    } finally {
      clearTimeout(timer);
    }
  }

  /** IMDb's public title suggestions: finds an id from a title when the page didn't expose one. */
  async function lookupImdbId(title, type) {
    const q = String(title || '').trim().toLowerCase();
    if (!q) return '';
    const { res, body } = await fetchJson('https://v3.sg.media-imdb.com/suggestion/x/' + encodeURIComponent(q) + '.json', 15000);
    if (!res.ok) return '';
    const list = ((body && body.d) || []).filter((x) => /^tt\d+$/.test(x.id || ''));
    const wantTv = type === 'tv';
    const typed = list.filter((x) => (wantTv ? /tvSeries|tvMiniSeries/.test(x.qid || '') : /movie|tvMovie/.test(x.qid || '')));
    const best = (type ? typed : list)[0] || list[0];
    return best ? best.id : '';
  }

  /** Returns { id, tracks } where tracks are ready for the background's track registry. */
  async function searchWyzie({ id, season, episode, language, key, title, type }) {
    if (!key) throw new Error('Add your free Wyzie API key first.');
    if (!id && title) id = await lookupImdbId(title, type).catch(() => '');
    if (!id) throw new Error('Missing TMDB or IMDb id.');
    const u = new URL('https://sub.wyzie.io/search');
    u.searchParams.set('id', id);
    if (season) u.searchParams.set('season', season);
    if (episode) u.searchParams.set('episode', episode);
    if (language) u.searchParams.set('language', language.split('-')[0]);
    u.searchParams.set('key', key);
    const { res, body } = await fetchJson(u.href, SEARCH_TIMEOUT_MS);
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
    return { id, tracks };
  }

  root.VDS = Object.assign(root.VDS || {}, { lookupImdbId, searchWyzie });
})(typeof globalThis !== 'undefined' ? globalThis : this);
