/* Settings schema shared by background, content script and popup. */
(function (root) {
  'use strict';

  const uiLang = (() => {
    try {
      const l = (root.navigator && root.navigator.language) || 'en';
      const base = l.split('-')[0];
      // An English UI most often wants a *second* language; default to Vietnamese otherwise the UI language.
      return base === 'en' ? 'vi' : l.startsWith('zh') ? l : base;
    } catch (_) {
      return 'vi';
    }
  })();

  const DEFAULTS = {
    enabled: true,
    // 'auto'      : real subtitle in secondaryLang when available, otherwise machine translation
    // 'track'     : only real subtitle tracks
    // 'translate' : always machine-translate the primary subtitle
    // 'off'
    mode: 'auto',
    secondaryLang: uiLang,
    translateProvider: 'google', // 'google' | 'chrome' (on-device Translator API, Chrome 138+)
    wyzieKey: '',
    position: 'above', // 'above' (above the site's subtitle) | 'top' | 'bottom'
    fontScale: 1,
    color: '#ffe066',
    bgOpacity: 0.35,
    bold: false,
    gap: 0.6, // em between the two subtitle lines in 'above' mode
    captureNetwork: true,
    embeddedPlayers: false,
    showBadge: true,
  };

  async function getSettings() {
    try {
      const got = await chrome.storage.sync.get(DEFAULTS);
      return Object.assign({}, DEFAULTS, got);
    } catch (_) {
      return Object.assign({}, DEFAULTS);
    }
  }

  function setSettings(patch) {
    return chrome.storage.sync.set(patch);
  }

  root.VDS = Object.assign(root.VDS || {}, { DEFAULTS, getSettings, setSettings });
})(typeof globalThis !== 'undefined' ? globalThis : this);
