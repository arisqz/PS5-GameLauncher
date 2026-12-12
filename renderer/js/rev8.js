import {state,on} from './state.js';
import {managedLauncherEffects,launcherEffectsAllowed} from './effectsLifecycle.js';
// Bounded warm-up of real CSS paint/compositor paths. WebView2 may evict them.
export function installPrewarming(){
 let timer=0, idle=0, active=null, last='', disposed=false;
 const root=document.documentElement;
 const allowed=()=>!disposed&&state.settings.shaderPrewarming!==false&&state.settings.hardwareAcceleration!==false&&state.settings.interfaceEffects!==false&&root.dataset.performance!=='performance'&&!state.settings.reduceMotion&&!matchMedia('(prefers-reduced-motion: reduce)').matches&&!document.hidden&&state.window.focused!==false&&!state.asleep&&!state.running.size&&!root.classList.contains('overlay-mode')&&(!managedLauncherEffects(state)||launcherEffectsAllowed(state,document.hidden));
 const signature=()=>[root.dataset.glass,root.dataset.performance,root.dataset.glow,root.dataset.sparks,JSON.stringify(state.settings.customTheme||{})].join('|');
 function stop(){clearTimeout(timer);timer=0;if(idle){if(window.cancelIdleCallback)cancelIdleCallback(idle);else clearTimeout(idle);idle=0;}if(active){active.remove();active=null;}}
 function warm(){idle=0;if(!allowed()||last===signature())return;const key=signature();const node=document.createElement('div');node.className='rev8-prewarm';node.setAttribute('aria-hidden','true');node.inert=true;
  const card=document.createElement('div');card.className='dlg-btn rev8-warm-card';const sw=document.createElement('span');sw.className='switch on';sw.append(document.createElement('i'));card.append(sw);node.append(card);document.body.append(node);active=node;
  requestAnimationFrame(()=>{if(active!==node||!allowed())return stop();card.animate([{transform:'translateY(2px) scale(.98)',opacity:.7},{transform:'none',opacity:1}],{duration:180});const p=document.createElement('i');p.className='rev8-warm-glint';card.append(p);timer=setTimeout(()=>{if(active===node&&allowed())last=key;stop();},280);});
 }
 function schedule(){stop();if(!allowed()||last===signature())return;timer=setTimeout(()=>{timer=0;if(!allowed())return;idle=window.requestIdleCallback?requestIdleCallback(warm,{timeout:1500}):setTimeout(warm,100);},1800);}
 for(const e of ['settings','running','window','sleep'])on(e,schedule);
 document.addEventListener('visibilitychange',schedule);window.addEventListener('custom-render',schedule);window.addEventListener('pagehide',()=>{disposed=true;stop();},{once:true});schedule();
}
