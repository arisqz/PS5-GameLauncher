import { syncEffects } from './customEffects.js';
// Renderer resolution and JS animation ceiling. CSS animations remain compositor-driven.
let last = '';
export function effectIntensity(value, mode, kind) {
  const auto = {performance:{glow:0,spark:0,glass:25,'light-strength':0},balanced:{glow:65,spark:55,glass:70,'light-strength':50},quality:{glow:100,spark:100,glass:100,'light-strength':75}};
  const fallback=(auto[mode]||auto.balanced)[kind];
  const n=value==='auto'||value==null ? fallback : Number(value);
  return Math.max(0,Math.min(100,Number.isFinite(n)?n:fallback))/100;
}
export function applyRenderSettings(s) {
  if(s.maxPerformance) s={...s,performanceMode:"performance",launcherResolution:"auto",launcherHz:"60",interfaceEffects:false,glowEffects:false,sparkEffects:false,liquidGlass:false,reduceMotion:true,fastQuickMenu:true,motionPolish:false};
  document.documentElement.dataset.maxPerformance=s.maxPerformance?"on":"off";
  document.documentElement.dataset.smoothTransitions=s.smoothTransitions===false?"off":"on";
  document.documentElement.dataset.focusTravel=s.focusTravel===false?"off":"on";
  const key = [s.maxPerformance,s.smoothTransitions,s.focusTravel,s.launcherResolution, s.launcherHz, s.performanceMode, s.interfaceEffects, s.glowEffects, s.sparkEffects, s.liquidGlass, s.reduceMotion, s.glowIntensity, s.sparkIntensity, s.glassIntensity, s.lightingIntensity, s.fastQuickMenu, s.motionPolish].join('|');
  if (last === key) return;
  last = key;
  const max = Math.max(1, screen.height * (devicePixelRatio || 1));
  const mode = s.performanceMode || "balanced";
  const h = Number(s.launcherResolution) || max * (mode === "performance" ? 0.65 : mode === "balanced" ? 0.85 : 1);
  window.launcherRenderScale = Math.min(1, Math.max(0.25, h / max));
  const hz = Number(s.launcherHz);
  window.launcherFrameMs = Number.isFinite(hz) && hz > 0 ? 1000 / Math.min(1000, Math.max(1, hz)) : s.launcherHz !== "infinite" && mode === "performance" ? 1000 / 60 : 0;
  document.documentElement.dataset.performance = s.performanceMode || 'balanced';
  document.documentElement.dataset.fastQuick = s.fastQuickMenu === false ? 'off' : 'on';
  document.documentElement.dataset.motionPolish = s.motionPolish === false ? 'off' : 'on';
  document.documentElement.dataset.effects = s.interfaceEffects === false ? 'off' : 'on';
  document.documentElement.dataset.glow = s.glowEffects === false ? 'off' : 'on';
  document.documentElement.dataset.sparks = s.sparkEffects === false ? 'off' : 'on';
  document.documentElement.dataset.glass = s.liquidGlass === true ? 'on' : 'off';
  for (const [key,css,def] of [["glowIntensity","glow",100],["sparkIntensity","spark",100],["glassIntensity","glass",100],["lightingIntensity","light-strength",65]]) {
    document.documentElement.style.setProperty(`--rev5-${css}`, String(effectIntensity(s[key],mode,css)));
  }
  const lens=document.querySelector("#rev4-glass-lens feDisplacementMap"); if(lens)lens.setAttribute("scale",String(30*effectIntensity(s.glassIntensity,mode,"glass")));
  syncEffects();
  window.dispatchEvent(new Event('custom-render'));
}
