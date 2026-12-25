// SPDX-License-Identifier: AGPL-3.0-only
import { api, emit } from '../state.js';
import { infoDialog } from '../ui/dialogs.js';
import { escapeHtml } from '../util.js';
import { t } from '../i18n.js';

let result, busy = false;

export async function checkGuide(disable = '') {
  if (busy) return;
  busy = true;
  try {
    result = await api.guideButton(disable);
  } catch (e) {
    if (!disable) result = null;
    else await infoDialog({ title: 'Guide Button', html: escapeHtml(t(e.message)) });
  } finally {
    busy = false;
    emit('guide-button');
  }
}

export function guideRows() {
  const rows = [
    {
      type: 'toggle',
      key: 'guideFocusLauncher',
      label: 'Guide Button Focuses Launcher',
      desc: 'When off, pressing the Guide / PS button while another window or game is focused won’t bring up the launcher or overlay, letting you use Steam Overlay and Steam Guide chords.',
    },
  ];
  if (result) {
    for (const [id, label] of [['steam', 'Steam'], ['gamebar', 'Xbox Game Bar']]) {
      const mode = result[id];
      if (mode === 'absent') continue;
      if (mode === 'off') {
        rows.push({ type: 'info', label, value: 'Shortcut off' });
      } else if (mode === 'on' || mode === 'default') {
        const steam = id === 'steam';
        rows.push({
          type: 'action', icon: 'gamepad',
          label: steam ? 'Disable Steam Guide Shortcut' : 'Disable Game Bar Guide Shortcut',
          value: mode === 'on' ? 'Conflict' : 'May conflict', valueClass: 'warn',
          desc: steam
            ? (result.running ? 'Exit Steam first. Then select this option to turn off Guide Button Focuses Steam.' : 'Turn off Guide Button Focuses Steam for the last active Steam account. Your Steam Input settings stay the same.')
            : 'Turn off the controller shortcut for this Windows user. Win + G still opens Game Bar.',
          run: () => checkGuide(id),
        });
      } else {
        rows.push({ type: 'info', label, value: 'Could not check',
          desc: id === 'steam' ? 'In Steam, open Settings and select Controller. Turn off Guide Button Focuses Steam.' : 'Check the controller shortcut in Windows Settings under Gaming.' });
      }
    }
    for (const app of result.remappers || []) {
      rows.push({ type: 'info', label: app, value: 'Running', desc: 'Check the Guide button binding in this app if the Quick Menu does not open.' });
    }
  } else rows.push({ type: 'info', label: 'Guide Button', value: result === null ? 'Check failed' : 'Checking...' });
  rows.push({ type: 'action', icon: 'refresh', label: 'Check Again', run: () => checkGuide(),
    desc: 'If another app opens, check its controller shortcuts. Steam needs to be closed before its setting can be changed.' });
  return rows;
}
