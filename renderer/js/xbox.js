// The Xbox library through Microsoft sign-in (src-tauri/src/xboxlive.rs):
// the app ID the user registered, the signed-in gamertag, signing in and out
// (Settings › Users and Accounts › Linked Platforms).

import { api, emit, pushNotification } from './state.js';
import { confirmDialog } from './ui/dialogs.js';
import { xboxLoginPage } from './ui/weblogin.js';
import { t } from './i18n.js';

/** { configured, account, signingIn, refreshing, games, error, redirect } */
export const xbox = { state: null };

api.on('xbox:state', (s) => {
  xbox.state = s;
  emit('xbox');
});

export async function loadXbox() {
  try {
    xbox.state = await api.xboxState();
  } catch {}
  emit('xbox');
}

const clean = (err) => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export async function xboxSignIn() {
  let start;
  try {
    start = await api.xboxLoginUrl();
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign in to Xbox', body: clean(err), icon: 'info', kind: 'system', template: 'A' });
    return false;
  }
  const r = await xboxLoginPage(start);
  if (!r) return false;
  return xboxLoginWith(r);
}

/**
 * Finish signing in with what Microsoft's page ended on ({ code, state } or
 * { error }). Also the setup's Xbox step.
 */
export async function xboxLoginWith(r) {
  // (The setup holds back pop-ups: not these.)
  const duringSetup = document.body.classList.contains('in-setup');
  if (r.error) {
    pushNotification({ error: true, title: 'Can’t sign in to Xbox', body: r.error, icon: 'info', kind: 'system', template: 'A', duringSetup });
    return false;
  }
  try {
    const res = await api.xboxLogin(r.code, r.state);
    pushNotification({ title: t('Signed in to Xbox as {name}', { name: res.account }), body: t('Your Xbox games are coming to the Game Library.'), icon: 'user', kind: 'system', duringSetup });
    return true;
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign in to Xbox', body: clean(err), icon: 'info', kind: 'system', template: 'A', duringSetup });
    return false;
  } finally {
    loadXbox();
  }
}

export async function xboxSignOut() {
  const ok = await confirmDialog({
    title: 'Sign out of Xbox?',
    message: 'Xbox games you haven’t installed leave the Game Library. Installed ones stay.',
    confirmLabel: 'Sign Out',
    danger: true,
  });
  if (!ok) return;
  try {
    xbox.state = await api.xboxLogout();
    emit('xbox');
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign out of Xbox', body: clean(err), icon: 'info', kind: 'system', template: 'A' });
  }
}

/** The row for the app ID the user registered (Settings and the setup). */
export function xboxAppIdRow() {
  return {
    type: 'text',
    key: 'xboxClientId',
    label: 'Xbox App ID',
    placeholder: '00000000-0000-0000-0000-000000000000',
    after: () => loadXbox(),
  };
}

/** Settings › Users and Accounts › Linked Platforms: the Xbox rows. */
export function xboxItems() {
  const s = xbox.state;
  if (!s) return [];
  const appId = xboxAppIdRow();
  if (s.signingIn) return [{ type: 'info', label: 'Xbox', value: 'Signing in…' }];
  if (!s.account) {
    return [
      s.configured ? { type: 'action', icon: 'user', label: 'Sign In to Xbox', run: () => xboxSignIn() } : null,
      appId,
      {
        type: 'note',
        label: t(
          'Signed in, the Xbox PC games you’ve played show in the Game Library, and those that aren’t installed download in the background through the Microsoft Store. It needs an app ID of your own (free): on portal.azure.com, App registrations › New registration, for Personal Microsoft accounts only, with the redirect URI {uri} as Public client/native. Enter its Application (client) ID here.',
          { uri: s.redirect }
        ),
      },
    ].filter(Boolean);
  }
  return [
    { type: 'info', label: 'Xbox', value: s.account },
    {
      type: 'action',
      icon: 'refresh',
      label: 'Refresh Xbox Library',
      value: s.refreshing ? 'Refreshing…' : s.error || t('{n} games', { n: s.games || 0 }),
      run: () => api.xboxRefresh(),
    },
    { type: 'action', icon: 'exit', label: 'Sign Out of Xbox', run: () => xboxSignOut() },
    appId,
    { type: 'note', label: 'Xbox Live lists the PC games you’ve played, not every game you own: a game appears once you’ve started it.' },
  ];
}
