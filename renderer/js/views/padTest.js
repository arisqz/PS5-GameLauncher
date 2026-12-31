// SPDX-License-Identifier: AGPL-3.0-only
import { api, state } from '../state.js';
import { topOverlay } from '../ui/overlay.js';
import { getPromptStyle } from '../input.js';
import { h } from '../util.js';
import { t } from '../i18n.js';

// Matches the native Stick bypass in PadLayout.cs. An untouched automatic
// stick can reach the corners. Don't show a radial limit on that input.
export function stickZone(config = {}, disabled = false) {
  const c = disabled ? {} : config;
  const inner = Math.max(c.inner || 0, c.buffer || 0);
  const outer = c.outer ?? 100;
  const curved = c.curve === 'custom' ? (c.power ?? 100) !== 100 : c.curve && c.curve !== 'linear';
  const tuned = inner || outer < 100 || c.anti || (c.max ?? 100) < 100 || curved ||
    c.invertX || c.invertY || (c.scaleX ?? 100) !== 100 || (c.scaleY ?? 100) !== 100 || c.rotation;
  const shape = ['cross', 'circle', 'square'].includes(c.shape) ? c.shape : tuned ? 'circle' : 'raw';
  return { shape, inner, outer };
}

const div = (cls, text) => h('div', { class: cls, text });
const pct = n => Math.round(100 * n) + '%';

function stickGraph(layout, side) {
  const left = side === 'left';
  const cfg = layout.disabled ? {} : layout[side] || {};
  const { shape, inner, outer } = stickZone(cfg);
  const title = left ? 'Left Stick' : 'Right Stick';
  const output = cfg.output || side;
  const to = { left: 'Left Stick', right: 'Right Stick', dpad: 'D-Pad', off: 'Unassigned' };
  const label = t(title) + (output !== side ? ' → ' + t(output === 'right' ? 'R' : output === 'left' ? 'L' : to[output]) : '');
  const inputDot = div('pt-dot pt-raw'), outputDot = div('pt-dot pt-out');
  const field = h('div', { class: 'pt-field pt-' + shape },
    div('pt-limit'), div('pt-zone'), div('pt-axes'), inputDot, outputDot);
  field.style.setProperty('--inner', inner + '%');
  field.style.setProperty('--outer', outer + '%');
  if (shape === 'square') field.style.setProperty('--maximum', (cfg.max ?? 100) + '%');
  const type = t({ raw: 'Raw', square: 'Square', circle: 'Circle', cross: 'Cross' }[shape]);
  const zone = div('pt-shape pt-' + shape, type);
  const values = div('pt-values');
  const graph = h('div', { class: 'pt-graph' }, div('pt-label', label), field, zone,
    div('pt-limits', t('Inner') + ' ' + inner + '%  ·  ' + t('Outer') + ' ' + outer + '%'), values);
  function position(dot, frame, key) {
    const x = frame?.[key+'X'] || 0, y = frame?.[key+'Y'] || 0;
    dot.style.left = (50 + x*50) + '%';
    dot.style.top = (50 - y*50) + '%';
    return 'X ' + pct(x) + '    Y ' + pct(y);
  }
  return { graph, update(sample) {
    position(inputDot, sample?.input, left ? 'L' : 'R');
    const analog = output === 'left' || output === 'right';
    outputDot.hidden = !analog;
    values.textContent = analog ? position(outputDot, sample?.output, output === 'left' ? 'L' : 'R') : t(to[output]);
  } };
}

function readout(title, family, names) {
  const buttons = div('pt-buttons');
  const bars = ['L', 'R'].map(key => {
    const fill = h('i'), percent = h('span');
    const bar = h('div', { class: 'pt-trigger' }, key + (family === 'ps' ? '2' : 'T'), h('div', {}, fill), percent);
    return { bar, update(frame) {
      const value = (frame?.[key] || 0) / 255;
      fill.style.transform = 'scaleX(' + value + ')';
      percent.textContent = pct(value);
    } };
  });
  const el = h('div', { class: 'pt-readout' }, div('pt-label', t(title)), buttons, ...bars.map(b => b.bar));
  return { el, update(frame) {
    const pressed = names.filter(b => b.bit & frame?.Buttons).map(b => t(b.label));
    buttons.textContent = pressed.join('  ·  ') || '—';
    for (const b of bars) b.update(frame);
  } };
}

// The preview lives outside the scrolling settings list. A layout change
// refreshes the plots and the next native sample, never the WebGL context.
export function mountPadPreview(page) {
  const panel = div('pad-test');
  const model = div('pt-model'), plots = div('pt-graphs'), readings = div('pt-readings');
  const hint = div('pt-status'), credit = div('pt-credit');
  panel.append(h('div', { class: 'pt-body' }, model, plots, readings),
    h('div', { class: 'pt-footer' }, credit, hint));
  page.append(panel);
  let family, layouts, graphs, input, output, animate, controller, timer, sample;
  let live = false, locked = false, disposed = false, busy = false;
  function changeModel(kind, names) {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    family = kind;
    animate = null;
    live = locked = false;
    const canvas = h('canvas', { width: 720, height: 480 });
    model.replaceChildren(canvas);
    credit.textContent = (family === 'ps' ? 'DualSense · Taohid Animation' : 'Xbox Elite · Rusfort') + ' · CC BY 4.0';
    input = readout('Physical Input', family, names);
    output = readout('Mapped Output', family, names);
    readings.replaceChildren(input.el, output.el);
    import('../ui/padModel.js').then(m => signal.aborted ? null : m.padModel(canvas, family, signal)).then(draw => {
      if (signal.aborted) return;
      animate = draw;
      animate(sample?.input);
    }).catch(error => {
      if (signal.aborted) return;
      console.warn('Controller model unavailable', error);
      model.replaceChildren(div('pt-fallback', t('3D preview unavailable')));
    });
  }

  const canTest = () => state.info.platform === 'linux' || !!state.passthrough?.enabled;
  function updateHint() {
    const menu = t(family === 'ps' ? 'Options' : 'Menu');
    const message = !canTest() ? t('Turn on Controller Passthrough to test a controller.') :
      !live ? t('Connect a controller of the selected type.') :
      locked ? t('{menu} to resume navigation', { menu }) : t('D-pad to navigate · {menu} to test buttons', { menu });
    hint.textContent = (layouts[family].disabled ? t('Layout Off') + ' · ' : '') + message;
  }
  const same = (a,b) => a === b || (a && b && a.Buttons === b.Buttons && a.L === b.L && a.R === b.R &&
    a.LX === b.LX && a.LY === b.LY && a.RX === b.RX && a.RY === b.RY);
  function update(next) {
    if (sample !== undefined && same(sample?.input, next?.input) && same(sample?.output, next?.output)) return;
    if (live !== !!next || sample === undefined) {
      live = !!next;
      if (!live) locked = false;
      updateHint();
    }
    sample = next;
    input.update(next?.input);
    output.update(next?.output);
    graphs.forEach(g => g.update(next));
    animate?.(next?.input);
  }
  async function poll() {
    if (disposed || busy) return;
    const overlay = topOverlay();
    if (document.hidden || (overlay && !overlay.el.classList.contains('with-preview'))) {
      timer = setTimeout(poll, 180);
      return;
    }
    const request = layouts;
    busy = true;
    const next = canTest() && await api.padPreview(family, request).catch(() => null);
    busy = false;
    if (disposed) return;
    // A reply from the previous family, game or slider position is stale.
    if (request === layouts) update(next || null);
    timer = setTimeout(poll, request !== layouts ? 0 : live ? 25 : 400);
  }
  return {
    key: '',
    configure(kind, layout, names, game) {
      const key = JSON.stringify([kind, game, layout, canTest()]);
      if (disposed || key === this.key) return;
      this.key = key;
      const switched = family !== kind;
      if (switched) changeModel(kind, names);
      layouts = { [kind]: layout };
      graphs = ['left', 'right'].map(side => stickGraph(layout, side));
      plots.replaceChildren(...graphs.map(g => g.graph));
      if (switched || !canTest()) {
        sample = undefined;
        update(null);
      } else {
        graphs.forEach(g => g.update(sample));
        updateHint();
      }
      clearTimeout(timer);
      poll();
    },
    testing(kind) { return live && kind === family; },
    handle(action, meta) {
      if (locked && action === 'back' && meta?.source !== 'gamepad') {
        locked = false;
        updateHint();
        return true;
      }
      if (!live || meta?.source !== 'gamepad' || getPromptStyle() !== family) return false;
      if (action === 'options') {
        locked = !locked;
        updateHint();
        return true;
      }
      return locked;
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      panel.remove();
    },
  };
}
