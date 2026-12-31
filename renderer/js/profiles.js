// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Local user profiles (name + avatar) for the welcome screen. The active
// profile is mirrored into the profileName / avatar / avatarImage /
// profileSteamId64 / profilePasscodeHash / profilePasscodeSalt settings, so
// the rest of the UI only ever reads those.

import { api, state, on, emit, refreshSteamView } from './state.js';
import { pickImage } from './ui/filebrowser.js';

const uid = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function fromSettings(s) {
  return { id: s.profileId || 'p1', name: s.profileName || 'Player', avatar: s.avatar || 0, image: s.avatarImage || null, steamId64: s.profileSteamId64 || null, passcodeHash: s.profilePasscodeHash || null, passcodeSalt: s.profilePasscodeSalt || null };
}

export function profiles() {
  const s = state.settings;
  const list = Array.isArray(s.profiles) && s.profiles.length ? s.profiles.map((p) => ({ ...p })) : [fromSettings(s)];
  // The active profile's fields live in the flat settings; keep them authoritative.
  const active = fromSettings(s);
  const i = list.findIndex((p) => p.id === active.id);
  if (i >= 0) list[i] = active;
  else list.unshift(active);
  return list;
}

export function activeProfileId() {
  return state.settings.profileId || profiles()[0].id;
}

async function save(patch) {
  const old = state.settings;
  state.settings = await api.setSettings(patch);
  if (old.profileId !== state.settings.profileId || old.profileSteamId64 !== state.settings.profileSteamId64) {
    emit('profile-changed');
    await refreshSteamView();
    emit('collections');
    if (old.profileSteamId64 !== state.settings.profileSteamId64) api.scan().catch(() => {});
  }
  emit('settings', null);
}

export async function useProfile(id) {
  const list = profiles();
  const p = list.find((x) => x.id === id);
  if (!p) return;
  await save({ profiles: list, profileId: p.id, profileName: p.name, avatar: p.avatar, avatarImage: p.image || null, profileSteamId64: p.steamId64 || null, profilePasscodeHash: p.passcodeHash || null, profilePasscodeSalt: p.passcodeSalt || null });
}

export async function addProfile(name) {
  const list = profiles();
  const p = { id: uid(), name: name || 'Player', avatar: list.length % 8, image: null };
  list.push(p);
  await save({ profiles: list, profileId: state.settings.profileId || list[0].id });
  return p;
}

export async function updateProfile(id, patch) {
  const list = profiles().map((p) => (p.id === id ? { ...p, ...patch } : p));
  const extra = {};
  if (id === activeProfileId()) {
    const p = list.find((x) => x.id === id);
    Object.assign(extra, { profileName: p.name, avatar: p.avatar, avatarImage: p.image || null, profileSteamId64: p.steamId64 || null, profilePasscodeHash: p.passcodeHash || null, profilePasscodeSalt: p.passcodeSalt || null });
  }
  await save({ profiles: list, ...extra });
}

export async function removeProfile(id) {
  const list = profiles();
  if (list.length < 2) return;
  const gone = list.find((p) => p.id === id);
  const rest = list.filter((p) => p.id !== id);
  if (gone && gone.image) api.removeProfileImage(gone.image).catch(() => {});
  if (id === activeProfileId()) {
    const p = rest[0];
    await save({ profiles: rest, profileId: p.id, profileName: p.name, avatar: p.avatar, avatarImage: p.image || null, profileSteamId64: p.steamId64 || null, profilePasscodeHash: p.passcodeHash || null, profilePasscodeSalt: p.passcodeSalt || null });
  } else await save({ profiles: rest });
}

/** Ask for a picture file; returns its app:// URL or null. */
export async function pickProfileImage(id) {
  const file = await pickImage('Choose a Profile Picture', 'avatar');
  if (!file) return null;
  const url = await api.pickProfileImage(file);
  if (!url) return null;
  const old = profiles().find((p) => p.id === id);
  await updateProfile(id, { image: url });
  if (old && old.image && old.image !== url) api.removeProfileImage(old.image).catch(() => {});
  return url;
}

// Settings edits to the active profile (Settings › Users and Accounts) are
// copied back into the list.
on('settings', (k) => {
  if (!['profileName', 'avatar', 'avatarImage'].includes(k)) return;
  const s = state.settings;
  if (!Array.isArray(s.profiles) || !s.profiles.length) return;
  const list = profiles();
  api.setSettings({ profiles: list }).then((saved) => (state.settings = saved)).catch(() => {});
});

export const hasPasscode = p => !!p?.passcodeHash;

// This is a local convenience lock. Nothing is sent to Steam.
async function derive(code, salt) {
  if (!/^\d{4}$/.test(code)) throw new Error('Expected four digits');
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', bytes.encode(code), 'PBKDF2', false, ['deriveBits']);
  const hash = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bytes.encode(salt), iterations: 600000 }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

export async function setProfilePasscode(id, code) {
  const passcodeSalt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  await updateProfile(id, {passcodeSalt, passcodeHash: await derive(code, passcodeSalt)});
}
export const clearProfilePasscode = id => updateProfile(id, {passcodeSalt: null, passcodeHash:null});
export const verifyProfilePasscode = async (p, code) =>
  hasPasscode(p) && p.passcodeSalt && (await derive(code, p.passcodeSalt)) === p.passcodeHash;
