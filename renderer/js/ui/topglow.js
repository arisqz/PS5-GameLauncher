// Launcher adapter for the reusable OrbitGlow renderer.
import {state,on} from '../state.js';
import {mouseActive} from '../input.js';
import {overlayCount} from './overlay.js';
import {OrbitGlow} from './orbit-glow.js';
import {launcherEffectsAllowed,managedLauncherEffects} from '../effectsLifecycle.js';
export {lightProfile,trailDuration,samplePixels} from './orbit-glow.js';
const BALANCED_ORBIT=Object.freeze({particleCount:224,fps:'adaptive',maxFps:90,maxDpr:1.25,brightnessGain:1.12});
const QUALITY_ORBIT=Object.freeze({particleCount:320,fps:'adaptive',maxFps:120,maxDpr:1.5,brightnessGain:1.12});
export function launcherOrbitConfig(mode){return mode==='quality'?QUALITY_ORBIT:BALANCED_ORBIT;}
export class TopGlow extends OrbitGlow {
  constructor(view){super(view,{
    state,on,mouseActive,overlayCount,
    particleCount:144,config:()=>launcherOrbitConfig(state.settings.performanceMode),
    surfaceActive:()=>launcherEffectsAllowed(state,document.hidden)&&!overlayCount(),
    windowPause:()=>managedLauncherEffects(state)&&!launcherEffectsAllowed(state,document.hidden),
  });}
}
