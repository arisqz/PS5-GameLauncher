// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Renderer mirror of src-tauri/src/spotify.rs (Official Spotify Web API + Connect).

import { api, emit } from './state.js';

export const spotify = {
  state: null,
  library: null,
};

let bound = false;

function bind() {
  if (bound) return;
  bound = true;
  api.on('spotify:state', (st) => {
    spotify.state = st;
    if (!st || st.status !== 'ready') {
      spotify.library = null;
    }
    emit('spotify', st);
  });
}

export async function loadSpotify() {
  bind();
  try {
    spotify.state = await api.spotifyState();
    emit('spotify', spotify.state);
  } catch {
    /* ignore */
  }
  return spotify.state;
}

export async function spotifySetup(clientId) {
  bind();
  spotify.state = await api.spotifySetup({ clientId });
  emit('spotify', spotify.state);
  return spotify.state;
}

export async function spotifyConnect() {
  bind();
  spotify.state = await api.spotifyConnect();
  emit('spotify', spotify.state);
  return spotify.state;
}

export async function spotifyDisconnect() {
  bind();
  spotify.library = null;
  spotify.state = await api.spotifyDisconnect();
  emit('spotify', spotify.state);
  return spotify.state;
}

export async function spotifyForget() {
  bind();
  spotify.library = null;
  spotify.state = await api.spotifyForget();
  emit('spotify', spotify.state);
  return spotify.state;
}

export const spotifyMark = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.72 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/></svg>';

export async function spotifyPage(playlist = null, offset = 0, refresh = false) {
  if (playlist) return api.spotifyTracks(playlist.id, offset);
  if (!offset && !refresh && spotify.library && Date.now() - spotify.library.time < 60000) return spotify.library.page;
  const account = spotify.state;
  const page = await api.spotifyPlaylists(offset);
  if (!offset && account === spotify.state && account?.status === 'ready') spotify.library = { time: Date.now(), page };
  return page;
}

export function playbackFor(playlist, items, index) {
  if (playlist.liked) return { uris: items.slice(index, index + 50).map(track => track.uri) };
  const song = items[index];
  return { contextUri: playlist.uri, trackUri: song?.uri, position: song?.index };
}

export async function spotifyPlay(opts) {
  return api.spotifyPlay(opts);
}

export function spotifyStatusText(st) {
  if (!st || !st.configured) return 'Not set up';
  if (st.status === 'ready') {
    const tier = st.product === 'premium' ? 'Premium' : st.product ? 'Free' : '';
    return [st.user || 'Connected', tier].filter(Boolean).join(' · ');
  }
  if (st.status === 'authorizing') return 'Waiting for Spotify in your browser…';
  if (st.status === 'connecting') return 'Connecting…';
  if (st.status === 'error') return st.error || 'Could not connect';
  if (st.status === 'needs-auth') return st.error || 'Ready to connect';
  return 'Not connected';
}
