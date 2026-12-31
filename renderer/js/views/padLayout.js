// SPDX-License-Identifier: AGPL-3.0-only
// Names describe physical positions. Keep the bit values in sync with PadLayout.Frame.
import { api, isInstalled, setSetting, state } from '../state.js';
import { confirmDialog, infoDialog } from '../ui/dialogs.js';
import { mountPadPreview } from './padTest.js';
import { t } from '../i18n.js';
import { linuxDefaultModel, linuxPadModels } from '../linuxPads.js';

const buttons = [
  ['a', 'Cross', 'A', 4096], ['b', 'Circle', 'B', 8192], ['x', 'Square', 'X', 16384], ['y', 'Triangle', 'Y', 32768],
  ['lb', 'L1', 'LB', 256], ['rb', 'R1', 'RB', 512], ['ls', 'L3', 'Left Stick Click', 64], ['rs', 'R3', 'Right Stick Click', 128],
  ['up', 'D-Pad Up', 'D-Pad Up', 1], ['down', 'D-Pad Down', 'D-Pad Down', 2],
  ['left', 'D-Pad Left', 'D-Pad Left', 4], ['right', 'D-Pad Right', 'D-Pad Right', 8],
  ['start', 'Options', 'Menu', 16], ['back', 'Create', 'View', 32], ['touch', 'Touch Pad Click', null, 65536],
];
const options = obj => Object.entries(obj).map(([value, label]) => ({ value, label }));
const curves = options({ linear: 'Linear', aggressive: 'Aggressive', relaxed: 'Relaxed', wide: 'Wide', extraWide: 'Extra Wide', custom: 'Custom' });
const header = label => ({ type: 'header', label });
const choice = (label, list, value, set, desc) => ({ type: 'choice', label, options: list, get: () => value, set, desc });

// One editor per Settings view. Browsing games or controllers never changes
// what is sent to a game. The first edit takes a copy of that family's defaults.
export function layoutSection(passthroughToggle, status) {
  let family = 'ps', game = '', group = 'buttons', preview;
  return { label: 'Controller Layout', selectGame(id) { game = id; },
    mountPreview(page) { return preview = mountPadPreview(page); },
    onLeave() { preview = null; },
    items() {
    const all = state.settings.padLayouts || {};
    const games = state.games.filter(g => g.category !== 'media' && isInstalled(g)).sort((a, b) => a.name.localeCompare(b.name));
    const selected = games.find(g => g.id === game);
    if (!selected) game = '';
    const custom = game && all.games?.[game]?.[family];
    const layout = custom || all[family] || {};
    const config = layout[group] || {};
    const ps = family === 'ps';
    const linux = state.info.platform === 'linux';
    const names = buttons.filter(b => (ps && !linux) || b[2]).map(b => ({ value: b[0], label: b[ps ? 1 : 2], bit: b[3] }));
    const triggers = ps ? { lt: 'L2', rt: 'R2' } : { lt: 'LT', rt: 'RT' };
    const targets = [...names, ...options(triggers), ...options({ off: 'Unassigned' })];
    const groups = { buttons: 'Buttons', left: 'Left Stick', right: 'Right Stick', lt: 'Left Trigger', rt: 'Right Trigger' };
    const save = next => {
      const updated = { ...all };
      if (game) {
        const games = { ...all.games };
        const own = { ...games[game] };
        if (next) own[family] = next;
        else delete own[family];
        if (Object.keys(own).length) games[game] = own;
        else delete games[game];
        updated.games = games;
      } else if (next) updated[family] = next;
      else delete updated[family];
      return setSetting('padLayouts', updated);
    };
    preview?.configure(family, layout, names, game);
    const changed = (key, v) => ({ ...layout, [group]: { ...config, [key]: v } });
    const edit = key => v => save(changed(key, v));
    const pick = (key, label, list, def, desc) => choice(label, list, config[key] ?? def, edit(key), desc);
    const toggle = (key, label, desc) => ({ type: 'toggle', label, desc, get: () => !!config[key], set: edit(key) });
    const range = (key, label, def, min, max, desc, unit = '%') => ({
      type: 'range', label, min, max, step: 1, unit, desc, commitOnClose: true,
      preview: v => preview?.configure(family, changed(key, v), names, game),
      get: () => config[key] ?? def, set: edit(key),
    });
    const info = status();
    const rows = [
      linux ? {
        type: 'toggle', label: 'Virtual Controller',
        desc: 'On the next launch, route gamepads through /dev/uinput. Menu input stays out of the virtual gamepad. Choose Real Controller in game options to bypass it.',
        get: () => !!state.settings.linuxVirtualController,
        set: async enabled => {
          if (enabled && !(await api.passthroughStatus())?.available) {
            return infoDialog({ title: 'Virtual Controller Unavailable', html: 'Your account needs write access to /dev/uinput. Check the Linux testing guide for the temporary permission. You can still edit and test layouts.' });
          }
          await setSetting('linuxVirtualController', enabled);
        },
      } : { ...passthroughToggle, label: 'Controller Passthrough', desc: 'Send a virtual controller to games. Requires HidHide and VIIPER. Turning this on reconnects your controller. Launcher and Quick Menu controls stay the same.' },
      linux && choice('Default Output', linuxPadModels, linuxDefaultModel(state.settings).value,
        v => setSetting('linuxPadEmulation', v),
        'The controller games see at the next launch. Change it per game in Options → Controller. Button prompts depend on the game.'),
      info && { ...info, label: 'Status' },
      linux ? { type: 'note', label: 'Game rumble requires a writable controller with force feedback. Motion, touch pad and adaptive triggers require Real Controller.' } :
        !state.settings.controllerPassthrough && { type: 'note', label: 'You can edit layouts now. Turn on passthrough to use them in games.' },
      choice('Controller', options({ ps: 'DualSense / Edge', xbox: 'Xbox / XInput' }), family, v => { family = v; },
        linux ? 'Choose the physical controller to edit. Steam Input and games using raw HID may also see this device.' :
          ps ? 'Applies to all DualSense and DualSense Edge controllers, including when emulating another controller.' : 'Applies to virtual Xbox controllers. Some GameInput games also read the physical controller.'),
      choice('Game', [{ value: '', label: 'All Games' }, ...games.map(g => ({ value: g.id, label: g.name, hint: all.games?.[g.id]?.[family] ? t('Custom') : '' }))],
        game, v => { game = v; }, game ? (custom ? 'This game has its own layout for this controller.' : 'Using All Games. Editing a control creates a separate layout for this game.') : 'Default for games without their own layout.'),
      selected?.controllerMode === 'real' && { type: 'note', label: 'This game uses the real controller. Change Controller in the game’s Options to use this layout.' },
      { type: 'toggle', label: 'Use Layout', get: () => !layout.disabled, set: v => save({ ...layout, disabled: !v }), desc: 'Turn off to bypass all changes without losing your settings.' },
      choice('Edit', options(groups), group, v => { group = v; }),
      header(groups[group]),
    ];
    if (group === 'buttons') {
      rows.push(...names.map(({ value, label }) => pick(value, label, targets, value,
        value === 'back' && ps ? 'When Create is used for capture, its press stays with the launcher.' : 'Choose the output for this physical button. To swap two buttons, change both assignments.')));
    } else {
      const stick = group === 'left' || group === 'right';
      if (stick) {
        rows.push(pick('output', 'Output', options({ left: 'Left Stick', right: 'Right Stick', dpad: 'D-Pad', off: 'Unassigned' }), group,
          'To swap sticks, send each to the opposite side. Both sticks can also share an output.'));
        if (config.output === 'dpad') rows.push(toggle('four', 'Four Directions Only'), range('threshold', 'D-Pad Threshold', 50, 1, 100),
          ...['up', 'down', 'left', 'right'].map(key => pick(key, names.find(b => b.value === key).label, targets, key)));
        rows.push(pick('shape', 'Dead Zone Shape', options({ auto: 'Automatic', circle: 'Circle', cross: 'Cross', square: 'Square' }), 'auto',
          'Automatic keeps raw input until you tune the stick, then uses Circle. Cross filters each axis separately. Square expands circular travel to reach all four corners.'));
      } else {
        rows.push(pick('output', 'Output', targets, group, 'Trigger outputs keep analog travel. Buttons activate at the soft pull threshold.'));
      }
      const outer = config.outer ?? 100;
      rows.push(
        range('inner', 'Inner Dead Zone', 0, 0, outer - 1, 'Ignore movement near the center or the start of a trigger pull.'),
        range('outer', 'Outer Dead Zone', 100, Math.max(config.inner || 0, config.buffer || 0) + 1, 100, 'Travel needed to reach maximum output. Lower this to reach full speed sooner.'),
        pick('curve', stick ? 'Stick Response Curve' : 'Trigger Response Curve', curves, 'linear', 'Aggressive reacts faster near the start. Relaxed, Wide and Extra Wide give finer control there.'),
        config.curve === 'custom' && range('power', 'Curve Exponent', 100, 10, 400, '100% is linear. Lower values respond faster and higher values respond more gradually.'),
        range('anti', 'Anti-Dead Zone', 0, 0, config.max ?? 100, 'Minimum output after movement begins. Raise this to overcome a game’s built-in dead zone.'),
        range('buffer', 'Anti-Dead Zone Buffer', 0, 0, outer - 1, 'Keep a quiet area before the minimum output starts. The larger of this and the inner dead zone applies.'),
        range('max', 'Maximum Output', 100, Math.max(1, config.anti || 0), 100),
      );
      if (stick) {
        rows.push(header('Axes'), toggle('invertX', 'Invert Horizontal Axis'), toggle('invertY', 'Invert Vertical Axis'),
          range('scaleX', 'Horizontal Scale', 100, 0, 200), range('scaleY', 'Vertical Scale', 100, 0, 200),
          range('rotation', 'Rotation', 0, -180, 180, 'Positive angles rotate clockwise.', '°'),
          header('Outer Ring'), pick('ring', 'Outer Ring Command', targets, 'off', 'Hold a button when the stick crosses the command radius, for example to sprint.'),
          range('radius', 'Command Radius', 76, 1, 100, 'Distance from the center after the response curve is applied.'),
          toggle('invertRing', 'Invert Outer Ring', 'Hold the command inside the radius, including at rest.'));
      } else {
        rows.push(header('Pull Commands'), pick('soft', 'Soft Pull', targets, 'off'), range('threshold', 'Soft Pull Threshold', 15, 1, config.click ?? 95),
          pick('full', 'Full Pull', targets, 'off', 'Adds a second command while the trigger is fully pulled.'),
          range('click', 'Full Pull Threshold', 95, config.threshold ?? 15, 100));
      }
    }
    rows.push(header('Reset'),
      { type: 'action', label: 'Reset ' + groups[group], run: async () => {
        if (await confirmDialog({ title: 'Reset ' + groups[group] + '?', message: 'Restore the original controls for this section only.', confirmLabel: 'Reset' })) {
          const next = { ...layout };
          delete next[group];
          await save(next);
        }
      } },
      (!game || custom) && { type: 'action', label: game ? 'Use All Games Layout' : 'Reset Controller Layout', run: async () => {
        if (await confirmDialog({ title: 'Reset Controller Layout?', message: game ? 'Remove this game’s custom layout for the selected controller.' : 'Restore this controller’s defaults. Individual game layouts stay unchanged.', confirmLabel: 'Reset' })) await save(null);
      } });
    return rows;
  } };
}
