// SPDX-License-Identifier: AGPL-3.0-only
// Only installed in the TV guest, before the first navigation.
(() => {
  if (self !== top || location.origin !== 'https://www.youtube.com' ||
      !/^\/tv(?:\/|$)/.test(location.pathname) || !window.MediaSource) return;
  const supports = MediaSource.isTypeSupported;
  // Chromium ignores unknown MIME parameters, so YouTube TV's negative capability
  // probes (width=99999, height=99999, framerate=9999, bitrate=2000000000,
  // eotf=catavision, channels=99, cryptoblockformat=invalidformat, etc.) all
  // return true. When they pass, YouTube TV assumes MSE ignores those constraints
  // and caps playback at 1080p / disables 60fps & 4K variants. Validate those
  // extended parameters so real codec checks still pass while impossible probes fail.
  const VALID_EOTF = new Set(['bt709', 'smpte2084', 'arib-std-b67']);
  function validExtraParams(type) {
    if (typeof type !== 'string' || !type.includes(';')) return true;
    const parts = type.split(';').slice(1);
    for (const raw of parts) {
      const eq = raw.indexOf('=');
      if (eq < 0) continue;
      const key = raw.slice(0, eq).trim().toLowerCase();
      const val = raw.slice(eq + 1).trim().replace(/^"|"$/g, '').toLowerCase();
      if (key === 'width') {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0 || n > 7680) return false;
      } else if (key === 'height') {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0 || n > 4320) return false;
      } else if (key === 'framerate') {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0 || n > 240) return false;
      } else if (key === 'bitrate') {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0 || n > 500000000) return false;
      } else if (key === 'channels') {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0 || n > 16) return false;
      } else if (key === 'eotf') {
        if (!VALID_EOTF.has(val)) return false;
      } else if (key === 'cryptoblockformat') {
        if (val !== 'subsample') return false;
      } else if (key === 'decode-to-texture') {
        if (val !== 'true' && val !== 'false') return false;
      } else if (key === 'experimental') {
        if (val !== 'allowed') return false;
      }
    }
    return true;
  }
  MediaSource.isTypeSupported = function isTypeSupported(type) {
    if (!validExtraParams(type)) return false;
    return supports.apply(this, arguments);
  };
})();

// Network blocking cannot separate ad slots from a successful player
// response. Filter just the TV player's metadata, never the media streams.
(() => {
  if (self !== top || location.origin !== 'https://www.youtube.com' ||
      !/^\/tv(?:\/|$)/.test(location.pathname)) return;
  const playerURL = /^https:\/\/(?:www\.youtube\.com|youtubei\.googleapis\.com)\/youtubei\/v1\/(?:player|next)(?:[?#]|$)/;
  const fields = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
  function clean(data) {
    if (!data || typeof data !== 'object') return false;
    let changed = false;
    for (const player of [data, data.playerResponse]) {
      if (!player || typeof player !== 'object') continue;
      for (const key of fields) {
        if (Object.hasOwn(player, key)) {
          delete player[key];
          changed = true;
        }
      }
    }
    return changed;
  }
  function filter(value) {
    if (typeof value !== 'string') {
      clean(value);
      return value;
    }
    if (!fields.some(k => value.includes('"' + k + '"'))) return value;
    const prefix = value.startsWith(")]}'") ? value.match(/^\)\]\}'\s*/)[0] : '';
    try {
      const obj = JSON.parse(value.slice(prefix.length));
      if (clean(obj)) return prefix + JSON.stringify(obj);
    } catch { /* Leave partial and non-JSON responses intact. */ }
    return value;
  }
  // Keep the browser's original Response, including headers and bodyUsed.
  for (const name of ['json', 'text']) {
    const read = Response.prototype[name];
    Response.prototype[name] = function (...args) {
      const result = read.apply(this, args);
      return playerURL.test(this.url) ? result.then(filter) : result;
    };
  }
  for (const name of ['response', 'responseText']) {
    const proto = XMLHttpRequest.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc?.configurable || !desc.get) continue;
    Object.defineProperty(proto, name, { ...desc, get() {
      const value = desc.get.call(this);
      if (this.readyState !== 4 || !playerURL.test(this.responseURL)) return value;
      return filter(value);
    } });
  }
  // Some sessions receive their first video with the HTML document.
  if (!Object.hasOwn(window, 'ytInitialPlayerResponse')) {
    let initial;
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true, enumerable: true,
      get: () => initial,
      set: value => { initial = filter(value); },
    });
  } else clean(window.ytInitialPlayerResponse);
})();
