/** For Minimize/Close, the actual foreground fullscreen launcher is the
 * authority over effects, not whether an unrelated game process still runs. */
export function managedLauncherEffects(state) {
  return state.settings.onLaunch==='minimize'||state.settings.onLaunch==='close';
}

export function launcherEffectsAllowed(state,hidden=false) {
  const w=state.window;
  if(managedLauncherEffects(state)){
    // The sleep event can trail native focus on restore. Real window state
    // is authoritative here, while the hidden/minimized guards still win.
    return !hidden&&w.focused!==false&&w.visible!==false&&w.minimized!==true&&w.fullscreen===true;
  }
  return !hidden&&w.focused!==false&&!state.asleep&&!(state.settings.gameResourceSaving!==false&&state.running.size);
}

/** Retain animation phase when a managed launcher parks its renderer. */
export class EffectClock {
  constructor(){this.pausedAt=null;this.elapsed=0;}
  pause(now){if(this.pausedAt===null)this.pausedAt=now;}
  resume(now){
    if(this.pausedAt===null)return 0;
    const elapsed=Math.max(0,now-this.pausedAt);
    this.elapsed+=elapsed;this.pausedAt=null;return elapsed;
  }
  visualTime(now){return (this.pausedAt??now)-this.elapsed;}
}
