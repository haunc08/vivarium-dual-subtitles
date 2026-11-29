/* Settings schema shared by background, content script and popup. */
(function (root) {
  'use strict';

  // Default second language: the browser's preferred non-English language (most content is English),
  // otherwise the browser language itself. Once the user picks one it's stored in sync storage.
  const defaultLang = (() => {
    try {
      const nav = root.navigator || {};
      const list = (nav.languages && nav.languages.length ? nav.languages : [nav.language || 'en']).filter(Boolean);
      const pick = list.find((l) => !/^en\b/i.test(l)) || list[0] || 'en';
      return /^zh/i.test(pick) || /^pt-br$/i.test(pick) ? pick : pick.split('-')[0].toLowerCase();
    } catch (_) {
      return 'en';
    }
  })();

  const DEFAULTS = {
    enabled: true,
    // Always 'auto': real subtitle in secondaryLang when available, otherwise machine translation.
    // (A track or "Machine translation" can still be forced per tab from the Tracks list.)
    mode: 'auto',
    secondaryLang: defaultLang,
    translateProvider: 'google', // 'google' | 'chrome' (on-device Translator API, Chrome 138+)
    wyzieKey: '',
    position: 'above', // 'above' (above the site's subtitle) | 'top' | 'bottom'
    fontScale: 1,
    color: '#ffe066',
    bgOpacity: 0,
    bold: false,
    gap: 0.6, // em between the two subtitle lines in 'above' mode
    captureNetwork: true,
    embeddedPlayers: false,
    showBadge: true,
  };

  async function getSettings() {
    try {
      const got = await chrome.storage.sync.get(DEFAULTS);
      // mode is always auto; page-subtitle detection is always on (no longer user-facing).
      return Object.assign({}, DEFAULTS, got, { mode: 'auto', captureNetwork: true });
    } catch (_) {
      return Object.assign({}, DEFAULTS);
    }
  }

  function setSettings(patch) {
    return chrome.storage.sync.set(patch);
  }

  root.VDS = Object.assign(root.VDS || {}, { DEFAULTS, getSettings, setSettings });
})(typeof globalThis !== 'undefined' ? globalThis : this);
