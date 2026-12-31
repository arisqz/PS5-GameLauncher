// SPDX-License-Identifier: AGPL-3.0-only
// uinput presents standard gamepad buttons and axes to evdev/SDL.
// The model is selected at launch and stays fixed across reconnects.
export const linuxPadModels = [
  { value: 'xbox360', label: 'Xbox Controller', hint: 'Xbox buttons' },
  { value: 'dualshock4', label: 'DualShock 4', hint: 'PlayStation buttons' },
  { value: 'dualsense', label: 'DualSense', hint: 'PlayStation buttons' },
];

export function linuxDefaultModel(settings) {
  return linuxPadModels.find(m => m.value === settings.linuxPadEmulation) || linuxPadModels[0];
}

export function linuxGameMode(game) {
  if (game.controllerMode === 'real') return 'real';
  return linuxPadModels.find(m => m.value === game.padEmulation)?.value || 'default';
}

export function linuxGamePatch(game, selected) {
  if (selected === linuxGameMode(game)) return null;
  if (selected === 'real') return { controllerMode: 'real' };
  if (selected !== 'default' && !linuxPadModels.some(m => m.value === selected)) return null;
  return { controllerMode: 'virtual', padEmulation: selected };
}
