// Rev4: short, bounded interaction effects. No continuous animation loop.
const root = document.documentElement;
const selector = '.set-item,.set-root-item,.set-nav-item,.tile,.hub-btn,.lib-tab,.ga-btn,.ga-tab,.tb-tab,.qm-btn,.qm-card,.qp-btn,.qp-row,.dlg-btn,.pom-item,.osk-key,.ss-tab,.ss-card,.cb-btn,.fp-btn,.psel-item';
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let observer, lastFocus = 0, lastPress = 0, active = new Set();
function enabled(kind) {
  return root.dataset[kind] === 'on' && root.dataset.effects === 'on' && root.dataset.performance !== 'performance' && !document.body.classList.contains('reduce-motion') && !reduced.matches && !document.hidden && root.dataset.effectsSleeping !== 'yes';
}
function dispose(el) { el.remove(); active.delete(el); }
function clear() { for (const el of active) dispose(el); }
function play(el, kind) {
  if (root.classList.contains('overlay-mode') && root.dataset.fastQuick === 'on' && el?.closest('.qm') && !el.closest('.qm-panel')) return;
  if (kind==='focus'&&el?.closest('.carousel')&&root.dataset.smoothTransitions==='on')return;
  if (!enabled(kind === 'spark' ? 'sparks' : 'glow') || !el?.isConnected || typeof el.animate !== 'function') return;
  if (el.closest('.qm.prewarm,.qm.closing,.qm:not(.open),.view:not(.active)')) return;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return;
  while (active.size >= 4) dispose(active.values().next().value);
  const layer = document.createElement('div');
  layer.className = `rev4-effect rev4-${kind}`;
  layer.setAttribute('aria-hidden','true');
  const spark = kind === 'spark';
  const computed=getComputedStyle(root);
  const intensity=Number(computed.getPropertyValue(spark?'--rev8-spark':'--rev8-glow') || computed.getPropertyValue(spark?'--rev5-spark':'--rev5-glow') || 1);
  if(intensity<=0)return;
  const x = spark ? r.right - r.height / 2 : r.left + r.width / 2;
  const y = r.top + r.height / 2;
  Object.assign(layer.style, {left:`${x}px`,top:`${y}px`,width:`${spark ? 1 : Math.min(r.width, 650)}px`,height:`${spark ? 1 : Math.min(r.height, 220)}px`});
  document.body.append(layer); active.add(layer);
  if (spark) {
    const count = Math.max(1,Math.round((root.dataset.performance === 'quality' ? 9 : 6)*intensity));
    for (let i=0; i<count; i++) {
      const p = document.createElement('i'); const a = i / count * Math.PI * 2 - .3;
      const d = (20 + (i%3)*9)*(.5+.5*intensity);
      p.style.setProperty('--dx',`${Math.cos(a)*d}px`); p.style.setProperty('--dy',`${Math.sin(a)*d}px`);
      p.style.setProperty('--rot',`${a}rad`); p.style.setProperty('--delay',`${i%3*12}ms`);
      layer.append(p);
    }
  }
  setTimeout(()=>dispose(layer), 620);
}
function onClassChanges(records) {
  const previous = new Map();
  for (const rec of records) if (!previous.has(rec.target)) previous.set(rec.target, rec.oldValue || '');
  for (const [el,old] of previous) {
    const had = name => old.split(/\s+/).includes(name);
    if (el.matches('.switch.on') && !had('on')) play(el,'spark');
    if (el.matches(selector) && el.classList.contains('focused') && !had('focused') && performance.now() - lastFocus > 110 && enabled('glow')) {
      lastFocus = performance.now(); play(el,'focus');
    }
  }
}
export function pulseConfirm(target) {
  if (!enabled('glow') || performance.now() - lastPress < 120) return;
  const el = target?.closest?.(selector) || [...document.querySelectorAll(selector.split(',').map(s=>s+'.focused').join(','))].reverse().find(n=>n.getClientRects().length && !n.closest('.view:not(.active),.qm:not(.open)'));
  if (el) { lastPress = performance.now(); play(el,'press'); }
}
export function syncEffects() {
  if (enabled('glow') || enabled('sparks')) {
    if (!observer) { observer = new MutationObserver(onClassChanges); observer.observe(document.body,{subtree:true,attributes:true,attributeFilter:['class'],attributeOldValue:true}); }
  } else { observer?.disconnect(); observer=undefined; clear(); }
}
export function setEffectsSleeping(asleep) { root.dataset.effectsSleeping = asleep ? 'yes' : 'no'; syncEffects(); }
export function installEffects() {
  document.addEventListener('click', e=>pulseConfirm(e.target), {passive:true,capture:true});
  document.addEventListener('visibilitychange', syncEffects);
  reduced.addEventListener?.('change',syncEffects);
  syncEffects();
}
