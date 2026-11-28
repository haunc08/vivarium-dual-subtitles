/*
 * Only used for the optional "embedded players" mode, where scripts are registered for all URLs.
 * Runs right before hook.js in the MAIN world: when this frame is NOT embedded in vivarium.st it
 * marks the page as already hooked so hook.js does nothing.
 */
(() => {
  let inside = false;
  try {
    const anc = location.ancestorOrigins;
    if (anc) {
      for (let i = 0; i < anc.length; i++) {
        if (/^https?:\/\/([^/]+\.)?vivarium\.st(:\d+)?$/i.test(anc[i])) inside = true;
      }
    }
  } catch (_) {
    /* ignore */
  }
  if (!inside) {
    try {
      Object.defineProperty(window, '__vdsHooked', { value: true, enumerable: false });
    } catch (_) {
      /* ignore */
    }
  }
})();
