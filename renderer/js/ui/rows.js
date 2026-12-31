// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Settings rows (toggle, choice, radio, range, text, action, card, info, drive, step),
// shared by the Settings view and the first-time setup: what a row shows and
// what pressing it does.

import { escapeHtml } from '../util.js';
import { icon } from '../icons.js';
import { state, setSetting } from '../state.js';
import { sfx } from '../sound.js';
import { optionsMenu, textDialog, sliderDialog } from './dialogs.js';
import { selectMenu, adjustSlider } from './psselect.js';
import { sliderHtml } from './slider.js';
import { t } from '../i18n.js';

/** The row's inside: its label, and its value or switch. */
export function rowHtml(d) {
  const s = state.settings;
  // Network names are untrusted literal strings, never translation keys.
  if (d.networkName) return `<span class="si-label">${icon(d.icon)}<bdi class="net-name">${escapeHtml(d.label)}</bdi></span>${d.locked ? icon('networkLock', 'net-lock') : ''}<span class="si-value dim ${d.connected ? 'ok' : ''}">${escapeHtml(t(d.value))}</span><span class="si-chev">${icon('chevronRight')}</span>`;
  const swatch = d.swatch && /^#[0-9a-f]{6}$/i.test(d.swatch) ? `<i class="design-sample" style="background:${d.swatch}"></i>` : '';
  // dot: a coloured dot before the label (Storage's key to its bar).
  const label = `<span class="si-label">${swatch}${d.dot ? `<b class="si-dot ${d.dot}"></b>` : ''}${d.icon ? icon(d.icon) : ''}<span>${escapeHtml(t(d.label))}</span></span>`;
  switch (d.type) {
    case 'toggle':
      return `${label}<span class="switch${(d.get ? d.get() : s[d.key]) ? ' on' : ''}"><i></i></span>`;
    case 'choice': {
      const cur = d.get ? d.get() : s[d.key];
      const opt = d.options.find((o) => String(o.value) === String(cur));
      return `${label}<span class="si-value">${escapeHtml(opt ? t(opt.label) : String(cur ?? ''))}</span>`;
    }
    // One of a few choices, each a row of its own: a tick on the chosen one.
    case 'radio':
      return `${label}<span class="si-radio">${d.get() ? icon('check') : ''}</span>`;
    case 'range': {
      const v = (d.get ? d.get() : s[d.key]) ?? 0;
      return `${label}<span class="si-value si-range">${sliderHtml(((v - (d.min || 0)) / ((d.max || 100) - (d.min || 0))) * 100, 'thin')}<span class="si-num">${v}${d.unit || ''}</span></span>`;
    }
    case 'text': {
      const v = (d.get ? d.get() : s[d.key]) || '';
      const shown = v ? (d.secret ? '•'.repeat(Math.min(12, v.length)) : v) : d.placeholder ? t('Not set') : '';
      return `${label}<span class="si-value${v ? '' : ' dim'}">${escapeHtml(shown)}</span>`;
    }
    case 'action':
      return `${label}${d.value !== undefined ? `<span class="si-value dim ${d.valueClass || ''}"><bdi>${escapeHtml(t(d.value))}</bdi></span>` : ''}${d.chev === false ? '' : `<span class="si-chev">${icon('chevronRight')}</span>`}`;
    // PS5 Linked Services row: coloured brand badge + platform name + status.
    case 'service':
      return `<span class="lp-row-left">${d.badgeHtml || ''}<span class="lp-name">${escapeHtml(t(d.label))}</span></span>${d.value !== undefined ? `<span class="si-value ${d.valueClass || 'dim'}"><bdi>${escapeHtml(t(d.value))}</bdi></span>` : ''}<span class="si-chev">${icon('chevronRight')}</span>`;
    case 'info':
      return `${label}<span class="si-value dim">${escapeHtml(t(d.value ?? ''))}</span>`;
    // A card that opens a page of its own (an emulator): a badge, a name over a line, a status.
    case 'card': {
      const logoCls = d.logo ? (d.fullLogo ? ' has-logo full-logo' : ' has-logo') : '';
      const badgeInner = d.logo
        ? `<img class="emu-logo" src="${escapeHtml(d.logo)}" alt="${escapeHtml(d.badge || d.label || '')}" decoding="async">`
        : `<b>${escapeHtml(d.badge || '')}</b>`;
      return `<span class="ec-badge emu-badge ${d.tone || ''}${logoCls}">${badgeInner}</span><span class="ec-text"><span class="ec-name">${escapeHtml(t(d.label))}</span><span class="ec-sub">${escapeHtml(t(d.sub || ''))}</span></span><span class="si-value ${d.valueClass || 'dim'}">${escapeHtml(t(d.value ?? ''))}</span><span class="si-chev">${icon('chevronRight')}</span>`;
    }
    case 'drive':
    case 'block':
      return d.html();
  }
  return label;
}

/** Press a row. rerender: draw the rows again (with their new values). */
export async function activateRow(d, el, rerender) {
  if (d.disabled) return;
  const s = state.settings;
  switch (d.type) {
    case 'toggle': {
      const next = !(d.get ? d.get() : s[d.key]);
      sfx.toggle(next);
      if (d.set) await d.set(next);
      else await setSetting(d.key, next);
      rerender();
      break;
    }
    case 'choice': {
      sfx.select();
      // get/set: a value that isn't a setting of its own (one encoder's settings, say).
      const cur = d.get ? d.get() : s[d.key];
      const menu = {
        anchor: el,
        index: Math.max(0, d.options.findIndex((o) => String(o.value) === String(cur))),
        items: d.options.map((o) => ({ label: t(o.label), hint: o.hint, value: o.value, checked: String(o.value) === String(cur) })),
      };
      // On a row: the PS5's drop-down beside it.
      const choice = el && el.isConnected ? await selectMenu(menu) : await optionsMenu({ ...menu, title: t(d.label), side: 'below-right' });
      if (choice && String(choice.value) !== String(cur)) {
        if (d.set) await d.set(choice.value);
        else await setSetting(d.key, choice.value);
        rerender();
      }
      break;
    }
    case 'radio':
      sfx.select();
      if (!d.get()) {
        await d.set();
        rerender();
      }
      break;
    case 'range': {
      sfx.select();
      const get = d.get || (() => s[d.key]);
      const set = d.set || ((nv) => setSetting(d.key, nv));
      const orig = get() ?? 0;
      // On a row: moved in place, as on the PS5 (it takes effect as it moves).
      if (d.commitOnClose) {
        const options = { title: t(d.label), value: orig, min: d.min, max: d.max, step: d.step, unit: d.unit, onChange: d.preview };
        const v = el?.isConnected ? await adjustSlider({ ...options, anchor: el }) : await sliderDialog(options);
        if (v !== null && v !== orig) await set(v);
      } else if (el && el.isConnected) await adjustSlider({ anchor: el, value: orig, min: d.min, max: d.max, step: d.step, unit: d.unit, onChange: (nv) => set(nv) });
      else {
        const v = await sliderDialog({ title: t(d.label), value: orig, min: d.min, max: d.max, step: d.step, unit: d.unit, onChange: (nv) => set(nv) });
        if (v === null) await set(orig);
      }
      rerender();
      break;
    }
    case 'text': {
      sfx.select();
      const initial = d.get ? (d.secret ? '' : d.get() || '') : s[d.key] || '';
      const v = await textDialog({ title: t(d.label), value: initial, secret: d.secret, placeholder: d.placeholder || '' });
      if (v !== null) {
        const before = d.get ? d.get() : s[d.key];
        if (d.set) await d.set(v.trim());
        else await setSetting(d.key, v.trim());
        // Something to do once a new value is in (a key to check, say).
        if (d.after && v.trim() !== (before || '')) await d.after(v.trim());
      }
      rerender();
      break;
    }
    case 'action':
    case 'service':
    case 'card':
    case 'drive':
    case 'step':
      if (!d.run) {
        sfx.bump();
        break;
      }
      sfx.select();
      await d.run(el);
      rerender();
      break;
    default:
      sfx.bump();
  }
}
