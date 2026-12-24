// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Renderer mirror of src-tauri/src/spotify.rs (Official Spotify Web API + Connect).

import { api, emit } from './state.js';

export const spotify = {
  state: null,
  playlists: null,
  playlistsAt: 0,
  loadingPlaylists: false,
  error: null,
};

let bound = false;

function bind() {
  if (bound) return;
  bound = true;
  api.on('spotify:state', (st) => {
    spotify.state = st;
    if (!st || st.status !== 'ready') {
      spotify.playlists = null;
      spotify.playlistsAt = 0;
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
  spotify.playlists = null;
  spotify.playlistsAt = 0;
  spotify.state = await api.spotifyDisconnect();
  emit('spotify', spotify.state);
  return spotify.state;
}

export async function spotifyForget() {
  bind();
  spotify.playlists = null;
  spotify.playlistsAt = 0;
  spotify.state = await api.spotifyForget();
  emit('spotify', spotify.state);
  return spotify.state;
}

export async function loadSpotifyPlaylists(force = false) {
  bind();
  if (spotify.loadingPlaylists) return spotify.playlists;
  if (!force && spotify.playlists && Date.now() - spotify.playlistsAt < 60000) return spotify.playlists;
  spotify.loadingPlaylists = true;
  spotify.error = null;
  try {
    const r = await api.spotifyPlaylists();
    spotify.playlists = (r && r.items) || [];
    spotify.playlistsAt = Date.now();
  } catch (e) {
    spotify.error = String(e?.message || e || 'Could not load Spotify playlists.').replace(/^Error:\s*/, '');
  } finally {
    spotify.loadingPlaylists = false;
    emit('spotify', spotify.state);
  }
  return spotify.playlists;
}

export async function loadSpotifyTracks(playlistId) {
  const r = await api.spotifyTracks(playlistId);
  return (r && r.items) || [];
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
