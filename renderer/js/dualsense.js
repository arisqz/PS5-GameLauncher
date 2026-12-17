// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// What connected DualSense controllers tell about themselves (battery,
// connection, firmware), read by the helper from the controllers it already
// listens to (main/native/syshelper.cs, PadInfo). Settings › Accessories shows
// it, and the quick menu's Accessories icon shows the battery. Xbox
// controllers that report a battery (GameInput, XboxPads) come in the same
// list, as model 'xbox' with a name, battery and power only.

import { api, state, emit } from './state.js';
import { t } from './i18n.js';

state.dualsense = [];

function apply(pads) {
  state.dualsense = Array.isArray(pads) ? pads : [];
  emit('dualsense');
}

/** Start listening (once per window: the launcher and the in-game overlay). */
export function initDualsense() {
  api.on('dualsense:state', apply);
  api.dualsenseInfo().then(apply).catch(() => {});
}

/** Read everything again from the controllers (firmware and MAC included). */
export function refreshDualsense() {
  return api.dualsenseInfo(true).then(apply).catch(() => {});
}

export function modelName(p) {
  if (p.model === 'xbox') return p.name || 'Wireless Controller';
  return p.model === 'edge' ? 'DualSense Edge Wireless Controller' : 'DualSense Wireless Controller';
}

/** The battery to show on the quick menu icon: the first controller that reports one. */
export function mainBattery() {
  return state.dualsense.find((p) => typeof p.battery === 'number') || null;
}

/** The PS5's battery icon for a controller: its level (empty to 5%, low to 40,
 *  half to 70, then full, as the PS5 sorts them), with the bolt while charging. */
export function batteryIcon(p) {
  const n = typeof p.battery === 'number' && p.battery >= 0 && p.battery <= 100 ? p.battery : null;
  const level = n === null ? null : n <= 5 ? 'Empty' : n <= 40 ? 'Low' : n <= 70 ? 'Half' : 'Full';
  return p.power === 'full' ? 'batteryCharged'
    : p.power === 'charging' ? (level === null ? 'batteryCharging' : level === 'Full' ? 'batteryCharged' : `batteryCharging${level}`)
      : level === null ? 'batteryUnknown'
        : `battery${level}`;
}

const POWER = {
  discharging: 'Discharging',
  charging: 'Charging',
  full: 'Fully Charged',
  voltage: 'Battery Voltage Problem',
  temperature: 'Battery Temperature Problem',
  error: 'Charging Error',
  unknown: 'Unknown',
  // An Xbox / XInput pad that tells Windows it's wired (on a cable, or a dongle in Xbox 360 mode).
  notReported: 'Battery Not Reported',
};

export function powerLabel(p) {
  return POWER[p.power] || 'Unknown';
}

export function batteryText(p) {
  if (typeof p.battery !== 'number') return t(p.power === 'notReported' ? 'Not Reported' : 'Unknown');
  // XInput only knows 4 levels.
  if (p.approx) return t(p.battery <= 5 ? 'Empty' : p.battery <= 30 ? 'Low' : p.battery <= 60 ? 'Medium' : 'Full');
  return `${p.battery}%`;
}

export function connectionLabel(p) {
  return p.connection === 'usb' ? 'USB' : p.connection === 'wireless' ? 'Wireless' : p.connection === 'xinput' ? 'XInput' : 'Bluetooth';
}
