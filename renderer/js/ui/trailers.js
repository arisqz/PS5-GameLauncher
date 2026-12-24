// SPDX-License-Identifier: AGPL-3.0-only
// Adapted from ByTiku’s v2.1.0 fork (issue #52).
// Steam Store trailers & unified 1:1 PS5 Store Media Viewer.
// Supports both classic direct MP4/WebM Steam trailers and newer CMAF/fMP4 HLS
// streams via MediaSource (zero external dependencies).

import { h, clamp } from '../util.js';
import { icon } from '../icons.js';
import { emit } from '../state.js';
import { sfx } from '../sound.js';
import { mountOverlay } from './overlay.js';
import { renderHints } from './glyphs.js';
import { t } from '../i18n.js';

function trustedMedia(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && /(^|\.)(steamstatic\.com|steamcontent\.com|steamcdn-a\.akamaihd\.net|cdn\.akamai\.steamstatic\.com|steampowered\.com)$/.test(u.hostname);
  } catch { return false; }
}

async function fetchMedia(url, options) {
  if (!trustedMedia(url)) throw new Error('Unsupported trailer source');
  return fetch(url, { ...options, credentials: 'omit', redirect: 'error' });
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function parseAttrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,\s]*))/g;
  let m;
  while ((m = re.exec(line))) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
}

function resolveUrl(rel, base) {
  try {
    return new URL(rel, base).href;
  } catch {
    return rel;
  }
}

function parseMediaPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let initUrl = null;
  const segments = [];
  let dur = 0;
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttrs(l.slice(11));
      if (attrs.URI) initUrl = resolveUrl(attrs.URI, baseUrl);
    } else if (l.startsWith('#EXTINF:')) {
      dur = parseFloat(l.slice(8).split(',')[0]) || 0;
    } else if (!l.startsWith('#')) {
      segments.push({ url: resolveUrl(l, baseUrl), start: total, duration: dur });
      total += dur;
      dur = 0;
    }
  }
  return { initUrl, segments, total };
}

function pickMasterStreams(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const audios = [];
  const videos = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(l.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) {
        audios.push({
          group: a['GROUP-ID'] || '',
          url: resolveUrl(a.URI, baseUrl),
          def: a.DEFAULT === 'YES',
        });
      }
    } else if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(l.slice(18));
      const next = lines[i + 1];
      if (next && !next.startsWith('#')) {
        const res = (a.RESOLUTION || '').split('x');
        const height = parseInt(res[1], 10) || 0;
        const bw = parseInt(a.BANDWIDTH, 10) || 0;
        videos.push({
          url: resolveUrl(next, baseUrl),
          codecs: a.CODECS || '',
          height,
          bw,
          audioGroup: a.AUDIO || '',
        });
        i++;
      }
    }
  }
  if (!videos.length) return null;
  const h264 = videos.filter((v) => !v.codecs || /avc1/i.test(v.codecs));
  const pool = h264.length ? h264 : videos;
  const capped = pool.filter((v) => !v.height || v.height <= 1080);
  const pickPool = capped.length ? capped : pool;
  pickPool.sort((a, b) => (b.height - a.height) || (b.bw - a.bw));
  const video = pickPool[0];
  let audio = null;
  if (video.audioGroup) {
    audio = audios.find((a) => a.group === video.audioGroup && a.def) || audios.find((a) => a.group === video.audioGroup) || null;
  } else if (audios.length) {
    audio = audios.find((a) => a.def) || audios[0];
  }
  return { video, audio };
}

function splitCodecs(codecsStr) {
  const parts = (codecsStr || '').split(',').map((s) => s.trim()).filter(Boolean);
  const v = parts.find((c) => /^(avc1|vp0?9|av01|hev1|hvc1)/i.test(c)) || 'avc1.640028';
  const a = parts.find((c) => /^(mp4a|opus|ac-3)/i.test(c)) || 'mp4a.40.2';
  return { v, a };
}

/**
 * Minimal CMAF/fMP4 HLS streamer backed by MediaSource for newer Steam trailers
 * that only expose hls_h264 master playlists.
 */
function attachHlsFmp4(videoEl, masterUrl, { mutedOnly = false, onFail = () => {} } = {}) {
  if (typeof MediaSource === 'undefined') {
    onFail();
    return () => {};
  }
  const ac = new AbortController();
  const { signal } = ac;
  let dead = false;
  let objUrl = null;
  let ms = null;
  let timer = 0;

  const cleanup = () => {
    if (dead) return;
    dead = true;
    clearInterval(timer);
    ac.abort();
    videoEl.removeEventListener('seeking', onSeek);
    try {
      videoEl.pause();
      videoEl.removeAttribute('src');
      videoEl.load();
    } catch {}
    if (objUrl) {
      URL.revokeObjectURL(objUrl);
      objUrl = null;
    }
    ms = null;
  };

  let tracks = [];
  let pumping = false;

  const waitUpdate = (sb) =>
    new Promise((resolve) => {
      if (!sb.updating) return resolve();
      sb.addEventListener('updateend', () => resolve(), { once: true });
    });

  const appendBuf = async (sb, data) => {
    if (dead || !ms || ms.readyState !== 'open') return false;
    await waitUpdate(sb);
    if (dead || !ms || ms.readyState !== 'open') return false;
    try {
      sb.appendBuffer(data);
      await waitUpdate(sb);
      return true;
    } catch {
      return false;
    }
  };

  const pumpTrack = async (tk) => {
    if (dead || tk.busy || tk.idx >= tk.pl.segments.length) return;
    const now = videoEl.currentTime || 0;
    const ahead = tk.bufferedTo - now;
    if (ahead > 10 && tk.idx > 0) return;
    tk.busy = true;
    try {
      if (!tk.initDone && tk.initData) {
        if (!await appendBuf(tk.sb, tk.initData)) throw new Error('init');
        tk.initDone = true;
      }
      while (!dead && tk.idx < tk.pl.segments.length) {
        const curT = videoEl.currentTime || 0;
        if (tk.bufferedTo - curT > 14 && tk.idx > 0) break;
        const seg = tk.pl.segments[tk.idx];
        const res = await fetchMedia(seg.url, { signal });
        if (!res.ok) throw new Error('seg');
        const buf = await res.arrayBuffer();
        if (dead) return;
        if (seg !== tk.pl.segments[tk.idx]) continue;
        const ok = await appendBuf(tk.sb, buf);
        if (!ok) throw new Error('segment');
        if (seg !== tk.pl.segments[tk.idx]) continue;
        tk.failures = 0;
        tk.idx++;
        tk.bufferedTo = Math.max(tk.bufferedTo, seg.start + seg.duration);
      }
    } catch {
      // Bound retries for expired playlists and fall back to another source.
      if (!dead && (tk.failures = (tk.failures || 0) + 1) >= 3) {
        cleanup();
        onFail();
      }
    } finally {
      tk.busy = false;
    }
  };

  const pumpAll = async () => {
    if (dead || pumping || !tracks.length || !ms || ms.readyState !== 'open') return;
    pumping = true;
    try {
      await Promise.all(tracks.map(pumpTrack));
      if (!dead && ms && ms.readyState === 'open' && tracks.every((tk) => tk.idx >= tk.pl.segments.length && !tk.busy && !tk.sb.updating)) {
        try { ms.endOfStream(); } catch {}
      }
    } finally {
      pumping = false;
    }
  };

  const onSeek = () => {
    if (dead || !tracks.length) return;
    const target = videoEl.currentTime || 0;
    let buffered = false;
    try {
      for (let i = 0; i < videoEl.buffered.length; i++) {
        if (target >= videoEl.buffered.start(i) - 0.5 && target <= videoEl.buffered.end(i) - 0.5) {
          buffered = true;
          break;
        }
      }
    } catch {}
    if (!buffered) {
      for (const tk of tracks) {
        let idx = tk.pl.segments.findIndex((s) => s.start + s.duration > target);
        if (idx < 0) idx = Math.max(0, tk.pl.segments.length - 1);
        tk.idx = idx;
        tk.bufferedTo = tk.pl.segments[idx] ? tk.pl.segments[idx].start : target;
      }
      pumpAll();
    }
  };

  (async () => {
    try {
      const mRes = await fetchMedia(masterUrl, { signal });
      if (!mRes.ok) throw new Error('master');
      const mText = await mRes.text();
      if (dead) return;

      let vUrl = masterUrl;
      let aUrl = null;
      let vCodec = 'avc1.640028';
      let aCodec = 'mp4a.40.2';

      if (mText.includes('#EXT-X-STREAM-INF')) {
        const picked = pickMasterStreams(mText, masterUrl);
        if (!picked) throw new Error('no-stream');
        vUrl = picked.video.url;
        aUrl = !mutedOnly && picked.audio ? picked.audio.url : null;
        const c = splitCodecs(picked.video.codecs);
        vCodec = c.v;
        aCodec = c.a;
      }

      const [vPlRes, aPlRes] = await Promise.all([
        fetchMedia(vUrl, { signal }),
        aUrl ? fetchMedia(aUrl, { signal }).catch(() => null) : Promise.resolve(null),
      ]);
      if (!vPlRes.ok || dead) throw new Error('vpl');
      const vPl = parseMediaPlaylist(await vPlRes.text(), vUrl);
      if (!vPl.initUrl || !vPl.segments.length) throw new Error('not-fmp4');

      let aPl = null;
      if (aPlRes && aPlRes.ok) {
        const parsedA = parseMediaPlaylist(await aPlRes.text(), aUrl);
        if (parsedA.initUrl && parsedA.segments.length) aPl = parsedA;
      }

      const vMime = `video/mp4; codecs="${vCodec}"`;
      const aMime = `audio/mp4; codecs="${aCodec}"`;
      if (!MediaSource.isTypeSupported(vMime)) throw new Error('codec');

      const [vInitBuf, aInitBuf] = await Promise.all([
        fetchMedia(vPl.initUrl, { signal }).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('vinit')))),
        aPl && MediaSource.isTypeSupported(aMime)
          ? fetchMedia(aPl.initUrl, { signal }).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (dead) return;

      ms = new MediaSource();
      objUrl = URL.createObjectURL(ms);
      videoEl.src = objUrl;

      await new Promise((resolve, reject) => {
        ms.addEventListener('sourceopen', resolve, { once: true });
        signal.addEventListener('abort', () => reject(new Error('abort')), { once: true });
      });
      if (dead || !ms || ms.readyState !== 'open') return;

      if (vPl.total > 0) {
        try { ms.duration = vPl.total; } catch {}
      }

      const vSb = ms.addSourceBuffer(vMime);
      tracks.push({ sb: vSb, pl: vPl, initData: vInitBuf, initDone: false, idx: 0, bufferedTo: 0, busy: false });

      if (aPl && aInitBuf) {
        try {
          const aSb = ms.addSourceBuffer(aMime);
          tracks.push({ sb: aSb, pl: aPl, initData: aInitBuf, initDone: false, idx: 0, bufferedTo: 0, busy: false });
        } catch {}
      }

      videoEl.addEventListener('seeking', onSeek);
      await pumpAll();
      if (!dead) {
        videoEl.play().catch(() => {});
        timer = setInterval(pumpAll, 700);
      }
    } catch {
      if (!dead) {
        cleanup();
        onFail();
      }
    }
  })();

  return cleanup;
}

/**
 * Attach a Steam trailer object to a <video> element with automatic fallback
 * across direct MP4/WebM streams and HLS fMP4. Returns a cleanup function.
 */
export function attachTrailer(videoEl, trailer, { background = false, muted = false, onReady = () => {}, onError = () => {} } = {}) {
  if (!videoEl || !trailer) {
    onError();
    return () => {};
  }
  let dead = false;
  let stopHls = null;
  let readyFired = false;

  const directList = background
    ? [trailer.mp4, trailer.webm, trailer.mp4_480, trailer.webm_480, trailer.micro].filter(trustedMedia)
    : [trailer.mp4, trailer.webm, trailer.mp4_480, trailer.webm_480].filter(trustedMedia);
  const microFallback = !background && trustedMedia(trailer.micro) ? [trailer.micro] : [];
  let idx = 0;

  const fireReady = () => {
    if (dead || readyFired) return;
    readyFired = true;
    onReady();
  };

  const onCanPlay = () => {
    if (dead) return;
    fireReady();
    videoEl.play().catch(() => {});
  };

  const onErr = () => {
    if (dead) return;
    tryNext();
  };

  videoEl.muted = !!muted;
  videoEl.playsInline = true;
  videoEl.loop = !!background;
  if (trailer.thumb) videoEl.poster = trailer.thumb;
  videoEl.addEventListener('playing', fireReady);
  videoEl.addEventListener('canplay', onCanPlay);
  videoEl.addEventListener('error', onErr);

  let triedHls = false;
  let triedMicro = false;

  const tryNext = () => {
    if (dead) return;
    if (idx < directList.length) {
      const url = directList[idx++];
      videoEl.src = url;
      videoEl.load();
      videoEl.play().catch(() => {});
      return;
    }
    if (!triedHls && trailer.hls) {
      triedHls = true;
      videoEl.removeEventListener('error', onErr);
      stopHls = attachHlsFmp4(videoEl, trailer.hls, {
        mutedOnly: false,
        onFail: () => {
          if (dead || !videoEl.isConnected) return;
          videoEl.addEventListener('error', onErr);
          tryNext();
        },
      });
      return;
    }
    if (!triedMicro && microFallback.length) {
      triedMicro = true;
      videoEl.src = microFallback[0];
      videoEl.load();
      videoEl.play().catch(() => {});
      return;
    }
    onError();
  };

  tryNext();

  return () => {
    if (dead) return;
    dead = true;
    videoEl.removeEventListener('playing', fireReady);
    videoEl.removeEventListener('canplay', onCanPlay);
    videoEl.removeEventListener('error', onErr);
    if (stopHls) {
      stopHls();
      stopHls = null;
    }
    try {
      videoEl.pause();
      videoEl.removeAttribute('src');
      videoEl.removeAttribute('poster');
      videoEl.load();
    } catch {}
  };
}

/**
 * 1:1 PS5 Store Fullscreen Media & Trailer Lightbox.
 * Supports seamless navigation across both trailers and screenshots.
 * items: [{ type: 'trailer', trailer }, { type: 'screenshot', shot }]
 */
export function openStoreMediaViewer(items, startIndex = 0, { gameName = '', onClose = null } = {}) {
  if (!Array.isArray(items) || !items.length) return null;
  let i = clamp(startIndex, 0, items.length - 1);
  let seq = 0;
  let stopVideo = null;
  let hudTimer = 0;
  let spinTimer = 0;
  let muted = false;

  const titleEl = h('div', { class: 'smv-title' });
  const subEl = h('div', { class: 'smv-sub', text: gameName || '' });
  const counterEl = h('div', { class: 'smv-count' });
  const topBar = h('div', { class: 'smv-top' }, h('div', { class: 'smv-titles' }, titleEl, subEl), counterEl);

  const img = h('img', { class: 'viewer-img smv-img', alt: '' });
  const vid = h('video', { class: 'smv-video', playsInline: true, preload: 'auto' });
  const spin = h('div', { class: 'viewer-spin smv-spin' });
  const centerState = h('div', { class: 'smv-state' });
  const stage = h('div', { class: 'smv-stage' }, img, vid, spin, centerState);

  const playBtn = h('button', { class: 'smv-btn fx', title: t('Pause'), html: icon('pause'), onclick: () => togglePlay() });
  const muteBtn = h('button', { class: 'smv-btn fx', title: t('Mute'), html: icon('volume'), onclick: () => toggleMute() });
  const curTimeEl = h('span', { class: 'smv-time', text: '0:00' });
  const durTimeEl = h('span', { class: 'smv-time', text: '0:00' });
  const fillEl = h('i', { class: 'smv-bar-fill' });
  const bufEl = h('i', { class: 'smv-bar-buf' });
  const barEl = h('div', { class: 'smv-bar' }, bufEl, fillEl);
  const progressRow = h('div', { class: 'smv-progress' }, playBtn, curTimeEl, barEl, durTimeEl, muteBtn);
  const hintsEl = h('div', { class: 'smv-hints' });
  const bottomBar = h('div', { class: 'smv-bottom' }, progressRow, hintsEl);

  const prevBtn = h('button', { class: 'viewer-nav prev', html: icon('chevronLeft'), onclick: (e) => { e.stopPropagation(); go(-1); } });
  const nextBtn = h('button', { class: 'viewer-nav next', html: icon('chevronRight'), onclick: (e) => { e.stopPropagation(); go(1); } });

  const root = h('div', { class: 'overlay viewer-overlay smv-overlay' }, stage, topBar, bottomBar, prevBtn, nextBtn);

  const showHud = () => {
    root.classList.remove('hud-hide');
    clearTimeout(hudTimer);
    const item = items[i];
    if (item && item.type === 'trailer' && !vid.paused) {
      hudTimer = setTimeout(() => {
        if (!vid.paused) root.classList.add('hud-hide');
      }, 3000);
    }
  };

  const flashState = (ic) => {
    centerState.innerHTML = icon(ic);
    centerState.classList.remove('pop');
    void centerState.offsetWidth;
    centerState.classList.add('pop');
  };

  const syncVideoUi = () => {
    const isPlaying = !vid.paused && !vid.ended;
    playBtn.innerHTML = icon(isPlaying ? 'pause' : 'play');
    playBtn.title = t(isPlaying ? 'Pause' : 'Play');
    muteBtn.innerHTML = icon(muted ? 'mute' : 'volume');
    muteBtn.title = t(muted ? 'Unmute' : 'Mute');
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
    const cur = vid.currentTime || 0;
    curTimeEl.textContent = fmtTime(cur);
    durTimeEl.textContent = fmtTime(dur);
    fillEl.style.width = dur ? `${clamp((cur / dur) * 100, 0, 100)}%` : '0%';
    let bufPct = 0;
    try {
      if (dur && vid.buffered.length) bufPct = clamp((vid.buffered.end(vid.buffered.length - 1) / dur) * 100, 0, 100);
    } catch {}
    bufEl.style.width = `${bufPct}%`;
    const item = items[i];
    if (item && item.type === 'trailer') {
      renderHints(hintsEl, [
        ['confirm', isPlaying ? 'Pause' : 'Play'],
        ['x', muted ? 'Sound' : 'Mute'],
        ...(items.length > 1 ? [['l1', 'Media']] : []),
        ['back', 'Close'],
      ]);
      emit('trailer-audio', isPlaying && !muted);
    }
  };

  const togglePlay = () => {
    if (items[i]?.type !== 'trailer') return;
    if (vid.paused || vid.ended) {
      if (vid.ended) vid.currentTime = 0;
      vid.play().catch(() => {});
      flashState('play');
    } else {
      vid.pause();
      flashState('pause');
    }
    syncVideoUi();
    showHud();
  };

  const toggleMute = () => {
    if (items[i]?.type !== 'trailer') return;
    muted = !muted;
    vid.muted = muted;
    sfx.move();
    flashState(muted ? 'mute' : 'volume');
    syncVideoUi();
    showHud();
  };

  const seekBy = (delta) => {
    if (items[i]?.type !== 'trailer' || !Number.isFinite(vid.duration) || vid.duration <= 0) return;
    vid.currentTime = clamp((vid.currentTime || 0) + delta, 0, vid.duration);
    sfx.move();
    syncVideoUi();
    showHud();
  };

  barEl.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!Number.isFinite(vid.duration) || vid.duration <= 0) return;
    const rect = barEl.getBoundingClientRect();
    const frac = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    vid.currentTime = frac * vid.duration;
    syncVideoUi();
    showHud();
  });

  vid.addEventListener('timeupdate', syncVideoUi);
  vid.addEventListener('progress', syncVideoUi);
  vid.addEventListener('loadedmetadata', syncVideoUi);
  vid.addEventListener('play', () => { syncVideoUi(); showHud(); });
  vid.addEventListener('pause', () => { syncVideoUi(); showHud(); });
  vid.addEventListener('waiting', () => spin.classList.add('on'));
  vid.addEventListener('playing', () => spin.classList.remove('on'));
  vid.addEventListener('ended', () => {
    syncVideoUi();
    showHud();
  });

  const tearDownVideo = () => {
    if (stopVideo) {
      stopVideo();
      stopVideo = null;
    }
    emit('trailer-audio', false);
  };

  const show = () => {
    const id = ++seq;
    clearTimeout(spinTimer);
    spin.classList.remove('on');
    tearDownVideo();
    const item = items[i];
    counterEl.textContent = `${i + 1} / ${items.length}`;
    prevBtn.style.display = i > 0 ? '' : 'none';
    nextBtn.style.display = i < items.length - 1 ? '' : 'none';

    if (item.type === 'trailer') {
      root.classList.add('is-trailer');
      root.classList.remove('is-shot');
      img.classList.remove('in');
      vid.classList.add('in');
      titleEl.textContent = item.trailer.name || t('Trailer');
      curTimeEl.textContent = '0:00';
      durTimeEl.textContent = '0:00';
      fillEl.style.width = '0%';
      bufEl.style.width = '0%';
      spin.classList.add('on');
      stopVideo = attachTrailer(vid, item.trailer, {
        background: false,
        muted,
        onReady: () => {
          if (id !== seq) return;
          spin.classList.remove('on');
          syncVideoUi();
          showHud();
        },
        onError: () => {
          if (id !== seq) return;
          spin.classList.remove('on');
        },
      });
      syncVideoUi();
      showHud();
      return;
    }

    // Screenshot mode
    root.classList.remove('is-trailer', 'hud-hide');
    root.classList.add('is-shot');
    vid.classList.remove('in');
    titleEl.textContent = t('Screenshots');
    renderHints(hintsEl, [
      ...(items.length > 1 ? [['l1', 'Media']] : []),
      ['back', 'Close'],
    ]);
    const shot = item.shot || {};
    const fullUrl = shot.full || shot.thumb || '';
    const thumbUrl = shot.thumb || fullUrl;
    if (thumbUrl) {
      img.src = thumbUrl;
      img.classList.add('in');
    } else {
      img.classList.remove('in');
    }
    if (fullUrl && fullUrl !== thumbUrl) {
      spinTimer = setTimeout(() => { if (id === seq) spin.classList.add('on'); }, 150);
      const loader = new Image();
      loader.onload = () => {
        if (id !== seq) return;
        clearTimeout(spinTimer);
        spin.classList.remove('on');
        img.src = fullUrl;
        img.classList.add('in');
      };
      loader.onerror = () => {
        if (id !== seq) return;
        clearTimeout(spinTimer);
        spin.classList.remove('on');
      };
      loader.src = fullUrl;
    }
  };

  const go = (d) => {
    const n = i + d;
    if (n < 0 || n >= items.length) {
      sfx.bump();
      return;
    }
    i = n;
    sfx.move();
    show();
  };

  root.addEventListener('mousemove', showHud);
  stage.addEventListener('click', () => {
    if (items[i]?.type === 'trailer') togglePlay();
    else ctl.close();
  });

  show();

  const ctl = mountOverlay(
    root,
    (action) => {
      const isTr = items[i]?.type === 'trailer';
      if (action === 'back') {
        sfx.back();
        ctl.close();
        return true;
      }
      if (action === 'l1') {
        go(-1);
        return true;
      }
      if (action === 'r1') {
        go(1);
        return true;
      }
      if (isTr) {
        if (action === 'confirm') togglePlay();
        else if (action === 'x') toggleMute();
        else if (action === 'left') seekBy(-10);
        else if (action === 'right') seekBy(10);
        else if (action === 'up' || action === 'down') showHud();
        return true;
      }
      if (action === 'left') go(-1);
      else if (action === 'right') go(1);
      else if (action === 'confirm') {
        sfx.back();
        ctl.close();
      }
      return true;
    },
    {
      closeDelay: 240,
      onClose: () => {
        clearTimeout(hudTimer);
        clearTimeout(spinTimer);
        tearDownVideo();
        if (typeof onClose === 'function') onClose();
      },
    }
  );

  return ctl;
}
