/* Popup UI: settings + per-tab track selection. */
(async () => {
  'use strict';
  const VDS = globalThis.VDS;
  const $ = (id) => document.getElementById(id);

  const LANGS = [
    'en', 'vi', 'es', 'fr', 'de', 'it', 'pt', 'pt-BR', 'ru', 'ja', 'ko', 'zh-CN', 'zh-TW', 'ar', 'hi', 'th', 'id', 'ms',
    'tr', 'nl', 'pl', 'sv', 'no', 'da', 'fi', 'el', 'he', 'cs', 'hu', 'ro', 'uk', 'fa', 'bn', 'tl', 'bg', 'hr', 'sr',
    'sk', 'sl', 'et', 'lv', 'lt', 'ca', 'ur', 'ta', 'te', 'ml', 'km', 'lo', 'my',
  ];

  const names = (() => {
    try {
      return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' });
    } catch (_) {
      return null;
    }
  })();
  const langName = (c) => {
    if (!c) return '';
    try {
      return (names && names.of(c)) || c;
    } catch (_) {
      return c;
    }
  };

  const SOURCE_LABEL = {
    captured: 'from page',
    remote: 'listed by page',
    hls: 'from stream',
    texttrack: 'from player',
    wyzie: 'Wyzie',
    file: 'your file',
  };

  // ?tab=<id> lets the popup be opened as a page for a specific tab (used by the e2e test).
  const forcedTab = parseInt(new URLSearchParams(location.search).get('tab') || '', 10);
  const [tab] = Number.isFinite(forcedTab)
    ? [await chrome.tabs.get(forcedTab).catch(() => null)]
    : await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = Number.isFinite(forcedTab) ? forcedTab : tab && tab.id;
  let settings = await VDS.getSettings();
  let state = null;
  let firstRender = true;
  let searching = false;

  function send(msg) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(Object.assign({ tabId }, msg), (res) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        if (!res) return reject(new Error('No response'));
        res.ok ? resolve(res.value) : reject(new Error(res.error));
      });
    });
  }

  function notice(text, kind) {
    const el = $('notice');
    el.textContent = text || '';
    el.className = 'notice' + (kind ? ' ' + kind : '');
    el.hidden = !text;
  }

  if (tab && tab.url && !/^https?:\/\/([^/]+\.)?vivarium\.st\//.test(tab.url)) {
    notice('Open a title on vivarium.st to use dual subtitles here.');
  }

  // ---- settings controls -----------------------------------------------------

  const langSel = $('secondaryLang');
  const allLangs = LANGS.includes(settings.secondaryLang) ? LANGS : [settings.secondaryLang, ...LANGS];
  allLangs
    .map((c) => [c, langName(c)])
    .sort((a, b) => a[1].localeCompare(b[1]))
    .forEach(([c, n]) => langSel.add(new Option(n, c)));

  const fields = ['enabled', 'secondaryLang', 'position', 'fontScale', 'bgOpacity', 'color', 'bold', 'translateProvider', 'wyzieKey'];

  function fillSettings() {
    for (const k of fields) {
      const el = $(k);
      if (!el || document.activeElement === el) continue;
      if (el.type === 'checkbox') el.checked = !!settings[k];
      else el.value = settings[k];
    }
    $('embeddedPlayers').checked = !!settings.embeddedPlayers;
    document.querySelectorAll('#swatches button').forEach((b) => b.classList.toggle('on', b.dataset.color === settings.color));
    const hasKey = !!settings.wyzieKey;
    $('keyGate').hidden = hasKey;
    $('searchForm').hidden = !hasKey;
    updateButtons();
  }

  // Buttons stay disabled until what they need is filled in.
  function updateButtons() {
    $('saveKey').disabled = !$('newKey').value.trim();
    const c = (state && state.context) || {};
    $('wyzieSearch').disabled = searching || !($('ctxId').value.trim() || c.title);
  }
  ['newKey', 'ctxId', 'ctxSeason', 'ctxEpisode'].forEach((id) => $(id).addEventListener('input', updateButtons));
  fillSettings();

  // Show the modifier key the way the OS labels it (⌥ Option on macOS).
  const isMac = /Mac/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');
  if (isMac) document.querySelectorAll('kbd[data-mod]').forEach((k) => (k.textContent = '⌥ Option'));

  for (const k of fields) {
    const el = $(k);
    if (!el) continue;
    const live = el.type === 'range' || el.type === 'password';
    el.addEventListener(live ? 'input' : 'change', () => {
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (el.type === 'range') v = parseFloat(v);
      if (k === 'wyzieKey') v = String(v).trim();
      settings[k] = v;
      VDS.setSettings({ [k]: v });
      if (k === 'color') fillSettings();
    });
  }

  document.querySelectorAll('#swatches button').forEach((b) =>
    b.addEventListener('click', () => {
      settings.color = b.dataset.color;
      VDS.setSettings({ color: settings.color });
      fillSettings();
    })
  );

  $('saveKey').addEventListener('click', async () => {
    const key = $('newKey').value.trim();
    if (!key) return $('newKey').focus();
    settings.wyzieKey = key;
    await VDS.setSettings({ wyzieKey: key });
    $('newKey').value = '';
    fillSettings();
    // The search form just appeared: rescan the page so id / season / episode are fresh.
    await rescan(true);
  });
  $('newKey').addEventListener('keydown', (e) => e.key === 'Enter' && $('saveKey').click());
  $('clearKey').addEventListener('click', async () => {
    settings.wyzieKey = '';
    await VDS.setSettings({ wyzieKey: '' });
    fillSettings();
  });

  $('embeddedPlayers').addEventListener('change', async (e) => {
    if (e.target.checked) {
      const ok = await chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
      if (!ok) {
        e.target.checked = false;
        return;
      }
      await VDS.setSettings({ embeddedPlayers: true });
      await send({ type: 'vds:sync-embed' }).catch(() => {});
      notice('Embedded players enabled. Reload the vivarium.st tab.', 'ok');
    } else {
      await VDS.setSettings({ embeddedPlayers: false });
      await send({ type: 'vds:sync-embed' }).catch(() => {});
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
    fillSettings();
    refresh();
  });

  // ---- state rendering ---------------------------------------------------------

  const relevant = (t) => t.source === 'file' || VDS.sameLang(t.lang, settings.secondaryLang);

  function renderMethod() {
    const pill = $('method');
    const text = $('methodText');
    const r = (state && state.resolved) || {};
    let st = 'idle';
    let label = 'Waiting for the player';
    if (!settings.enabled) {
      st = 'off';
      label = 'Off';
    } else if (r.mode === 'track') {
      const t = state.tracks.find((x) => x.id === r.secondaryId);
      st = 'track';
      label = 'Real subtitle' + (t && SOURCE_LABEL[t.source] ? ' · ' + SOURCE_LABEL[t.source] : '');
    } else if (r.mode === 'translate') {
      st = 'translate';
      label = settings.translateProvider === 'chrome' ? 'Chrome on-device translator' : 'Google Translate';
    }
    pill.dataset.state = st;
    text.textContent = label;
    pill.title = label;
  }

  async function downloadTrack(t, btn) {
    btn.disabled = true;
    try {
      const cues = await send({ type: 'vds:get-cues', trackId: t.id });
      const blob = new Blob([VDS.toSrt(cues)], { type: 'application/x-subrip;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = VDS.subtitleFileName(t.label, t.lang);
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (e) {
      notice('Download failed: ' + e.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function trackItem(value, title, meta, checked, tags, track) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'secondary';
    input.value = value;
    input.checked = checked;
    input.addEventListener('change', () => send({ type: 'vds:select', secondaryId: value || null }).catch((e) => notice(e.message, 'error')));
    const text = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = title;
    name.title = title;
    const m = document.createElement('span');
    m.className = 'meta';
    m.textContent = meta;
    text.append(name, m);
    const tagWrap = document.createElement('span');
    for (const [t, on] of tags) {
      const s = document.createElement('span');
      s.className = 'tag' + (on ? ' on' : '');
      s.textContent = t;
      tagWrap.append(s);
    }
    if (track) {
      const dl = document.createElement('button');
      dl.type = 'button';
      dl.className = 'dl';
      dl.title = 'Download .srt (e.g. to upload in the player)';
      dl.setAttribute('aria-label', 'Download ' + title + ' as .srt');
      dl.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 2v8m0 0L4.5 6.5M8 10l3.5-3.5M3 13h10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      dl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        downloadTrack(track, dl);
      });
      tagWrap.append(dl);
    }
    tagWrap.className = 'end';
    label.append(input, text, tagWrap);
    li.append(label);
    return li;
  }

  function renderTracks() {
    const ul = $('tracks');
    ul.textContent = '';
    const r = (state && state.resolved) || {};
    const sel = (state && state.secondaryId) || '';
    const tracks = state ? state.tracks.filter(relevant).sort((a, b) => b.ts - a.ts) : [];
    $('trackCount').textContent = tracks.length ? '(' + tracks.length + ')' : '';
    ul.append(trackItem('', 'Automatic', 'Best track, else translation', sel === '', []));
    ul.append(trackItem('translate', 'Machine translation', 'Translate the subtitle shown by the site', sel === 'translate', r.mode === 'translate' ? [['on', true]] : []));
    for (const t of tracks) {
      const meta = [SOURCE_LABEL[t.source] || t.source, t.hasCues ? t.count + ' lines' : ''].filter(Boolean).join(' · ');
      const tags = r.secondaryId === t.id ? [['on', true]] : [];
      ul.append(trackItem(t.id, t.label || langName(t.lang) || 'Subtitles', meta, sel === t.id, tags, t));
    }
  }

  let lastTranslating = null;
  function renderTiming() {
    const r = (state && state.resolved) || {};
    const translating = r.mode === 'translate';
    // Collapse when timing is synced with the player; expand again when a real track is used.
    if (translating !== lastTranslating) {
      lastTranslating = translating;
      $('timingCard').open = !translating;
    }
    $('timingCard').classList.toggle('disabled', translating);
    $('timingHint').hidden = !translating;
    $('keysHint').hidden = translating;
    const o = translating ? 0 : (state && state.offset) || 0;
    $('offsetVal').textContent = translating ? 'synced' : (o > 0 ? '+' : '') + o.toFixed(2) + ' s';
  }

  function renderContext(force) {
    const c = (state && state.context) || {};
    if (force || !$('ctxId').value) $('ctxId').value = c.tmdb || c.imdb || '';
    if (force || !$('ctxSeason').value) $('ctxSeason').value = c.season || '';
    if (force || !$('ctxEpisode').value) $('ctxEpisode').value = c.episode || '';
  }

  function render() {
    renderMethod();
    renderTracks();
    renderTiming();
    renderContext();
    updateButtons();
    if (firstRender && state) {
      firstRender = false;
      arrangeSections();
    }
  }

  /**
   * When the page or a search already offers tracks in the chosen language, Tracks comes first and
   * is expanded; otherwise "Find subtitles" comes first and is expanded.
   */
  function arrangeSections() {
    const found = !!state && state.tracks.some((t) => t.source !== 'file' && VDS.sameLang(t.lang, settings.secondaryLang));
    const find = $('findCard');
    const tracks = $('tracksCard');
    if (found) find.before(tracks);
    else tracks.before(find);
    tracks.open = found;
    find.open = !found;
  }

  async function refresh() {
    if (tabId == null) return render();
    try {
      state = await send({ type: 'vds:get-state' });
    } catch (_) {
      state = null;
    }
    render();
  }

  /** Re-reads id / season / episode from the tab. `force` overwrites what's in the fields. */
  async function rescan(force) {
    if (tabId == null) return;
    try {
      state = await send({ type: 'vds:rescan' });
    } catch (_) {
      return;
    }
    render();
    if (force) renderContext(true);
    updateButtons();
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'vds:state' && msg.tabId === tabId) {
      state = msg.state;
      render();
    }
  });

  // ---- actions ---------------------------------------------------------------

  document.querySelectorAll('[data-offset]').forEach((b) =>
    b.addEventListener('click', () => send({ type: 'vds:offset', delta: parseFloat(b.dataset.offset) }).then(refresh))
  );
  $('offsetReset').addEventListener('click', () => send({ type: 'vds:offset', reset: true }).then(refresh));

  $('loadFile').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      const text = await f.text();
      const res = await send({ type: 'vds:add-file', name: f.name, text });
      notice('Loaded ' + f.name + ' (' + res.count + ' lines).', 'ok');
      await refresh();
      $('tracksCard').open = true;
    } catch (err) {
      notice(err.message, 'error');
    }
    e.target.value = '';
  });

  $('wyzieSearch').addEventListener('click', async () => {
    const btn = $('wyzieSearch');
    const c = (state && state.context) || {};
    searching = true;
    updateButtons();
    btn.textContent = 'Searching…';
    try {
      // The search runs here in the popup: a slow search can't outlive the background worker this way.
      const found = await VDS.searchWyzie({
        id: $('ctxId').value.trim(),
        season: $('ctxSeason').value.trim(),
        episode: $('ctxEpisode').value.trim(),
        language: settings.secondaryLang,
        key: settings.wyzieKey,
        title: c.title || '',
        type: c.type || '',
      });
      const res = await send({ type: 'vds:wyzie-results', tracks: found.tracks, imdb: /^tt/.test(found.id) ? found.id : '' });
      if (found.id && !$('ctxId').value) $('ctxId').value = found.id;
      if (res.count) {
        notice('Found ' + res.count + ' ' + langName(settings.secondaryLang) + ' subtitle(s).', 'ok');
        await refresh();
        arrangeSections();
      } else {
        notice('No ' + langName(settings.secondaryLang) + ' subtitles found.');
      }
      refresh();
    } catch (err) {
      notice(err.message, 'error');
    } finally {
      searching = false;
      btn.textContent = 'Search';
      updateButtons();
    }
  });

  refresh().then(() => rescan(false));
})();
