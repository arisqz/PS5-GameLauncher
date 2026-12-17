// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Epic Games through Legendary (src-tauri/src/legendary.rs): the account the
// launcher is signed in to, Legendary itself, and signing in and out
// (Settings › Users and Accounts › Linked Platforms).

import { api, state, emit, pushNotification } from './state.js';
import { confirmDialog } from './ui/dialogs.js';
import { epicLoginPage } from './ui/weblogin.js';
import { t } from './i18n.js';

/** { installed, version, installing, progress, error, account, signingIn, refreshing, games, installs } */
export const epic = { state: null };

api.on('legendary:state', (s) => {
  epic.state = s;
  emit('epic');
});

export async function loadEpic() {
  try {
    epic.state = await api.legendaryState();
  } catch {}
  emit('epic');
}

const clean = (err) => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * Sign in: Legendary first (downloaded once, with the user's OK), then Epic's
 * own sign-in page in the launcher; the code it ends on signs Legendary in.
 */
export async function epicSignIn() {
  const s = epic.state || {};
  if (!s.installed) {
    const ok = await confirmDialog({
      title: 'Sign in to Epic Games?',
      message:
        'Epic games download through Legendary, a free open-source Epic Games client. It is downloaded once from its GitHub page (about 18 MB) and kept up to date by the launcher. Then you sign in on Epic’s own page.',
      confirmLabel: 'Download',
    });
    if (!ok) return false;
    try {
      epic.state = await api.legendaryInstall();
      emit('epic');
    } catch (err) {
      pushNotification({ error: true, title: 'Can’t download Legendary', body: clean(err), icon: 'info', kind: 'system', template: 'A' });
      return false;
    }
  }
  const code = await epicLoginPage();
  if (!code) return false;
  return epicLoginWithCode(code);
}

/**
 * Sign Legendary in with the code Epic's page ended on (Legendary is
 * downloaded first when it isn't yet). Also the setup's Epic step.
 */
export async function epicLoginWithCode(code) {
  // (The setup holds back pop-ups: not these.)
  const duringSetup = document.body.classList.contains('in-setup');
  try {
    const r = await api.legendaryLogin(code);
    pushNotification({ title: t('Signed in to Epic Games as {name}', { name: r.account }), body: t('Your Epic games are coming to the Game Library.'), icon: 'user', kind: 'system', duringSetup });
    return true;
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign in to Epic Games', body: clean(err), icon: 'info', kind: 'system', template: 'A', duringSetup });
    return false;
  } finally {
    loadEpic();
  }
}

export async function epicSignOut() {
  const ok = await confirmDialog({
    title: 'Sign out of Epic Games?',
    message: 'Games you haven’t installed leave the Game Library. Games installed through the launcher stay installed and start offline where they can.',
    confirmLabel: 'Sign Out',
    danger: true,
  });
  if (!ok) return;
  try {
    epic.state = await api.legendaryLogout();
    emit('epic');
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign out of Epic Games', body: clean(err), icon: 'info', kind: 'system', template: 'A' });
  }
}

/** Settings › Users and Accounts › Linked Platforms: the Epic Games rows. */
export function epicItems() {
  const s = epic.state;
  if (!s) return [{ type: 'info', label: 'Epic Games', value: state.info.epic ? 'Installed' : 'Not detected' }];
  if (s.installing) return [{ type: 'info', label: 'Epic Games', value: t('Downloading Legendary… {p}%', { p: Math.round((s.progress || 0) * 100) }) }];
  if (s.signingIn) return [{ type: 'info', label: 'Epic Games', value: 'Signing in…' }];
  if (!s.account) {
    return [
      { type: 'action', icon: 'user', label: 'Sign In to Epic Games', value: s.error || (state.info.epic ? 'Epic Games Launcher found' : undefined), run: () => epicSignIn() },
      {
        type: 'note',
        label:
          'Signed in, every game on your Epic account shows in the Game Library and downloads in the background, without the Epic Games Launcher. Games the Epic Games Launcher installed keep starting and updating through it.',
      },
    ];
  }
  return [
    { type: 'info', label: 'Epic Games', value: s.account },
    {
      type: 'action',
      icon: 'refresh',
      label: 'Refresh Epic Games Library',
      value: s.refreshing ? 'Refreshing…' : t('{n} games', { n: s.games || 0 }),
      run: () => api.legendaryRefresh(),
    },
    { type: 'action', icon: 'exit', label: 'Sign Out of Epic Games', run: () => epicSignOut() },
    { type: 'note', label: t('Downloads use Legendary {v}, a free open-source Epic Games client.', { v: s.version || '' }) },
  ];
}
