// The dark "stage" behind the welcome screen: a spotlight from the upper left,
// a hazy floor, and the PS5's background particles (ui/ps5particles.js) along
// a band near the bottom. It sits between the hero art and the views, so
// fading it out reveals the home screen's hero underneath.
//
// With rays (the login and setup screens) it is the PS5's own background
// light (ui/ps5light.js), drawn on the particles' canvas with the particles in
// it; without WebGL2, the Settings light worked out on the CPU (ui/lightbg.js).

import { h } from '../util.js';
import { lightBackground } from './lightbg.js';
import { Ps5Particles } from './ps5particles.js';

export class BootStage {
  /**
   * rays: the PS5's background light instead of the drawn spotlight, as on its login and setup screens.
   * particles: the PS5 preset, 'bottom' (login) or 'spread' (setup).
   */
  constructor({ rays = false, particles = 'bottom' } = {}) {
    this.canvas = h('canvas', { class: 'bs-particles' });
    this.particles = new Ps5Particles(this.canvas, particles, { light: rays });
    // The light comes with the particles when WebGL2 can draw it.
    this.gpuLight = !!this.particles.light;
    this.light = rays && !this.gpuLight ? lightBackground() : null;
    let backdrop = [];
    if (this.light) backdrop = [this.light.el];
    else if (!rays) backdrop = [h('div', { class: 'bs-base' }), h('div', { class: 'bs-beam' }, h('div', { class: 'bs-shafts' })), h('div', { class: 'bs-source' }), h('div', { class: 'bs-floor' })];
    this.el = h('div', { class: `boot-stage${rays ? ' with-rays' : ''}` }, ...backdrop, this.canvas, h('div', { class: 'bs-black' }));
  }

  /** parent: where it goes (default: behind the views). */
  mount(parent = null) {
    if (parent) parent.append(this.el);
    else document.getElementById('app').insertBefore(this.el, document.getElementById('views'));
    if (this.light) this.light.start();
    this.particles.start();
    // Fade in from black.
    requestAnimationFrame(() => this.el.classList.add('lit'));
    return this;
  }

  /** Switch the particles' preset ('bottom' or 'spread'); the ones there drift over. */
  setParticles(name) {
    this.particles.setPreset(name);
  }

  /** Fade the particles out (the light stays): no new ones, and the layer fades. */
  dimParticles() {
    // In the PS5's light they fade inside it (the canvas holds the light too).
    if (this.gpuLight) this.particles.fadeOut(0.9);
    else {
      this.particles.fadeOut();
      this.el.classList.add('no-particles');
    }
  }

  /** Fade the whole stage away, then remove it. */
  async leave(ms = 700) {
    this.el.style.setProperty('--leave', `${ms}ms`);
    this.el.classList.add('leave');
    await new Promise((r) => setTimeout(r, ms + 50));
    this.destroy();
  }

  destroy() {
    if (this.light) this.light.stop();
    this.particles.destroy();
    this.el.remove();
    // Let go of the canvas's pictures now (a few full-screen buffers) rather
    // than whenever it is collected.
    this.canvas.width = 0;
    this.canvas.height = 0;
  }
}
