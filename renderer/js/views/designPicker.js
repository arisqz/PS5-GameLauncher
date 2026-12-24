// SPDX-License-Identifier: AGPL-3.0-only
import { t } from '../i18n.js';
import { state, setSetting } from '../state.js';
import { clamp, h } from '../util.js';
import { sfx } from '../sound.js';
import { applyAppearance } from '../appearance.js';
import { FocusList, mountOverlay } from '../ui/overlay.js';
import { setLightTheme } from '../ui/ps5light.js';
import { designColors, hsv, toHex } from '../ui/designColors.js';

const labels = ['Background', 'Light Rays and Floor', 'Particle Colour 1', 'Particle Colour 2', 'Particle Colour 3'];

export function designRows() {
  const colors = designColors(state.settings);
  return [
    { type: 'header', label: 'Background Light' },
    ...labels.map((label, index) => ({
      type: 'action', label, value: colors[index], swatch: colors[index],
      desc: index === 0 ? 'Bright backgrounds are shaded to keep text readable.' :
        index === 1 ? 'One colour for the rays and their glow on the floor.' :
          'Mix three colours for the particles on Home and the welcome screen.',
      run: () => pickColor(index),
    })),
    { type: 'action', icon: 'restart', label: 'Reset Custom Colours', run: () => setSetting('designColors', []) },
  ];
}

// Keep the preview in the light pass. No settings writes while dragging.
function pickColor(index) {
  return new Promise((resolve) => {
    const colors = designColors(state.settings);
    const values = hsv(colors[index]);
    const sample = h('span', { class: 'design-sample' });
    const output = h('span');
    const heading = h('div', { class: 'design-title' }, h('span', { text: t(labels[index]) }), sample, output);
    const maxima = [360, 100, 100];
    const bars = ['Hue', 'Saturation', 'Brightness'].map((label, i) => {
      const rail = h('div', { class: 'design-rail' }, h('i'));
      const row = h('button', { class: 'design-slider fx fx-in', role: 'slider', 'aria-label': t(label),
        'aria-valuemin': '0', 'aria-valuemax': String(maxima[i]) },
        h('span', { text: t(label) }), h('span'), rail);
      const change = (e) => {
        const rect = rail.getBoundingClientRect();
        values[i] = Math.round(maxima[i] * clamp((e.clientX - rect.x) / rect.width, 0, 1));
        draw();
      };
      row.onpointerdown = (e) => {
        if (e.button !== 0) return;
        nav.set(i);
        row.setPointerCapture(e.pointerId);
        change(e);
      };
      row.onpointermove = (e) => { if (row.hasPointerCapture(e.pointerId)) change(e); };
      return row;
    });
    const done = h('button', { class: 'dlg-btn fx', text: t('Done'), onclick: () => ctl.close(true) });
    const cancel = h('button', { class: 'dlg-btn fx', text: t('Cancel'), onclick: () => ctl.close(false) });
    const panel = h('div', { class: 'dialog design-panel' }, heading, ...bars, h('div', { class: 'dlg-btns' }, done, cancel));
    const root = h('div', { class: 'overlay dialog-overlay design-overlay' }, panel);
    const ctl = mountOverlay(root, (action) => {
      const i = nav.index;
      if (action === 'back') ctl.close(false);
      else if (action === 'confirm') ctl.close(i !== 4);
      else if (action === 'up' || action === 'down') {
        const next = action === 'up' ? Math.min(i - 1, 2) : Math.min(i + 1, 3);
        if (next >= 0 && (i < 3 || action === 'up')) nav.set(next);
      } else if (action === 'left' || action === 'right') {
        if (i >= 3) nav.set(action === 'left' ? 3 : 4);
        else {
          const value = values[i] + (action === 'left' ? -1 : 1) * (i === 0 ? 3 : 1);
          values[i] = i === 0 ? (value + 360) % 360 : clamp(value, 0, 100);
          draw();
        }
      }
      return true;
    }, { onClose(save) {
      if (save) {
        sfx.select();
        resolve(setSetting('designColors', colors));
      } else {
        sfx.back();
        applyAppearance();
        resolve();
      }
    } });
    const nav = new FocusList([...bars, done, cancel], { onChange: () => sfx.move() });
    root.onpointerdown = (e) => { if (e.target === root) ctl.close(false); };
    function draw() {
      const [hue,sat] = values;
      const color = colors[index] = toHex(values);
      sample.style.background = color;
      output.textContent = color;
      bars.forEach((bar,i) => {
        bar.children[1].textContent = Math.round(values[i]) + (i ? '%' : '\u00B0');
        bar.setAttribute('aria-valuenow', String(Math.round(values[i])));
        bar.lastChild.firstChild.style.left = (100 * values[i] / maxima[i]) + '%';
      });
      bars[1].lastChild.style.background = 'linear-gradient(90deg, white, ' + toHex([hue,100,100]) + ')';
      bars[2].lastChild.style.background = 'linear-gradient(90deg, black, ' + toHex([hue,sat,100]) + ')';
      setLightTheme(5, colors);
    }
    draw();
  });
}
