// SPDX-License-Identifier: AGPL-3.0-only
import { api, emit, state } from '../state.js';
import { t } from '../i18n.js';
import { optionsMenu, confirmDialog, textDialog } from '../ui/dialogs.js';

let status, adapters, error, busy = '', visible = false, revision = 0;
const changed = () => emit('network');
const linux = () => state.info.platform === 'linux';
const windows = (page) => api.openExternal('ms-settings:' + page);
const wifiSettings = { type: 'action', label: 'Open Windows Wi-Fi Settings', icon: 'settings', run: () => windows('network-wifi'),
  desc: 'Turn Wi-Fi on or off, add a hidden network or set up an enterprise connection.' };

async function refreshStatus() {
  try { status = await api.networkStatus(); }
  catch { status = { level: 'unknown' }; }
  changed();
}

function statusRows() {
  const levels = { internet: 'Connected', limited: 'Sign-in may be required', local: 'Local network only', offline: 'Not connected', unknown: 'Unavailable' };
  const kind = status?.kind;
  return [
    { type: 'info', label: 'Internet Connection', value: levels[status?.level] || 'Checking...' },
    kind && { type: 'info', label: 'Connection Method', icon: kind === 'ethernet' ? 'ethernet' : kind === 'wifi' ? 'wifiFull' : 'wifi',
      value: kind === 'wifi' ? 'Wi-Fi' : kind === 'ethernet' ? 'Wired LAN' : 'Other' },
    { type: 'action', label: 'Check Connection Status', icon: 'refresh', run: refreshStatus },
    !linux() && { type: 'action', label: 'Open Windows Network Settings', icon: 'settings', run: () => windows('network-status') },
  ];
}

// No background monitoring. Display the cached Windows list first, then scan on entry.
async function update(request) {
  // Ignore a pending scan if a connection command supersedes it.
  if (busy && (busy !== 'Searching for networks' || request.op === 'scan')) return;
  const token = ++revision;
  busy = { scan: 'Searching for networks', connect: 'Connecting', disconnect: 'Disconnecting', forget: 'Forgetting network' }[request.op];
  error = '';
  changed();
  const scan = request.op === 'scan';
  try {
    if (scan && !adapters) {
      const cached = await api.wifi({ op: 'list' });
      if (token !== revision) return;
      adapters = cached;
      changed();
      if (!visible || !adapters.length) return;
    }
    const result = await api.wifi(request);
    if (scan && token === revision) adapters = result;
  } catch (e) {
    if (token === revision) error = e.message;
  } finally {
    if (token !== revision) return;
    if (!scan) {
      try { adapters = await api.wifi({ op: 'list' }); }
      catch (e) { error ||= e.message; }
      await refreshStatus();
    }
    busy = '';
    if (!visible) adapters = null;
    changed();
  }
}

async function actions(adapter, n, anchor) {
  if (busy && busy !== 'Searching for networks') return;
  const items = [];
  if (n.connected) items.push({ label: 'Disconnect', id: 'disconnect' });
  else if (n.available) items.push({ label: 'Connect', id: 'connect' });
  if (n.saved && !n.managed) items.push({ label: 'Forget', id: 'forget' });
  if (!linux()) items.push({ label: 'Wi-Fi Settings', id: 'windows' });
  const choice = await optionsMenu({ anchor, items });
  if (!choice || !visible) return;
  const op = choice.id;
  if (op === 'windows') return wifiSettings.run();
  const request = { op, adapter: adapter.id, key: n.key, profile: n.profile };
  if (op === 'forget') {
    if (!(await confirmDialog({ title: 'Forget Network', message: t(linux() ? 'Forget “{name}”? You may need the password to reconnect.' : 'Remove “{name}” from Windows? You may need the password to reconnect.', { name: linux() ? n.name : n.profile }),
      confirmLabel: 'Forget', danger: true }))) return;
  } else if (op === 'connect') {
    if (!n.connectable || (!n.saved && n.auth === 'other')) {
      if (linux()) { error = 'Set up this network in your desktop’s Wi-Fi settings first.'; changed(); return; }
      if (await confirmDialog({ title: 'Wi-Fi', message: 'Windows needs to set up this connection. Open Wi-Fi settings?', confirmLabel: 'Open Settings' })) await wifiSettings.run();
      return;
    }
    if (!n.saved && n.auth !== 'open') {
      request.password = await textDialog({ title: t('Password for “{name}”', { name: n.name }), secret: true, okLabel: 'Connect' });
      if (request.password === null) return;
    } else if (!n.saved && !(await confirmDialog({ title: 'Open Network',
      message: t(linux() ? '“{name}” is unsecured. Connect and save it?' : '“{name}” is unsecured. Connect and save it in Windows?', { name: n.name }), confirmLabel: 'Connect' }))) return;
  }
  if (visible) await update(request);
}

function networkRow(adapter, n) {
  const icon = !n.available ? 'wifiOffline' : n.signal >= 75 ? 'wifiFull' : n.signal >= 50 ? 'wifiMid' : n.signal >= 25 ? 'wifiLow' : 'wifiWeak';
  return { type: 'action', label: n.name, icon, networkName: true, connected: n.connected, locked: n.available && n.auth !== 'open',
    value: n.connected ? 'Connected' : !n.available ? 'Out of range' : n.saved ? 'Saved' : n.auth === 'open' ? 'Open' : n.auth === 'other' ? (linux() ? 'Enterprise' : 'Windows') : n.auth === 'WPA3SAE' ? 'WPA3' : 'WPA2',
    desc: n.managed ? 'Managed by your organisation.' : !n.saved && n.auth !== 'other' ? linux() ? 'NetworkManager saves the connection after it succeeds.' : 'Windows saves this network after a successful connection.' : '',
    run: (el) => actions(adapter, n, el) };
}

function wifiRows() {
  const rows = [];
  if (busy) rows.push({ type: 'header', label: busy, busy: true });
  if (error) rows.push({ type: 'note', label: error });
  if (adapters?.length === 0) rows.push({ type: 'info', icon: 'wifiOffline', label: 'Wi-Fi', value: 'No adapter detected' });
  for (const a of adapters || []) {
    if (adapters.length > 1) rows.push({ type: 'header', label: a.name });
    if (a.error) {
      rows.push({ type: 'note', label: a.error });
      continue;
    }
    if (a.warning) rows.push({ type: 'note', label: a.warning });
    if (!a.networks.length && !busy && !a.warning) rows.push({ type: 'note', label: 'No networks found. Check that Wi-Fi is on and scan again.' });
    for (const saved of [true, false]) {
      const group = a.networks.filter((n) => !!(n.saved || n.connected) === saved)
        .sort((a,b) => Number(!!b.connected) - Number(!!a.connected) || (b.signal || 0) - (a.signal || 0));
      if (!group.length) continue;
      rows.push({ type: 'header', label: saved ? 'Registered Networks' : 'Networks Found' });
      rows.push(...group.map((n) => networkRow(a, n)));
    }
  }
  if (!linux() && (adapters?.some((a) => a.error?.includes('location')) || error?.includes('location'))) {
    rows.push({ type: 'action', label: 'Location Permissions', run: () => windows('privacy-location') });
  }
  rows.push({ type: 'action', label: 'Scan Again', icon: 'refresh', run: () => update({ op: 'scan' }) }, !linux() && wifiSettings);
  return rows;
}

export const networkCategory = {
  id: 'network', label: 'Network', icon: 'wifi',
  sections: [
    { label: 'Connection Status', items: statusRows, onEnter: refreshStatus },
    { label: 'Set Up Internet Connection', items: wifiRows,
      onEnter() { visible = true; update({ op: 'scan' }); },
      onLeave() {
        visible = false; adapters = null; error = '';
        if (busy === 'Searching for networks') { revision++; busy = ''; }
      } },
  ],
};
