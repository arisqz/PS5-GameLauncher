// Rev5: bounded, opt-in scene effects; no polling when there is no playing video.
import { state, on } from './state.js';
import {launcherEffectsAllowed,managedLauncherEffects} from './effectsLifecycle.js';
const root = document.documentElement;
let wallpaper, wallpaperKey, timer, canvas, ctx, lastColor, sampleFailures = 0, lastVideo, idleTimer;
export const percent = (v, fallback=100) => Number.isFinite(Number(v)) ? Math.max(0,Math.min(100,Number(v))) : fallback;
const live=()=>launcherEffectsAllowed(state,document.hidden);
const motion = () => live() && root.dataset.performance !== 'performance' && !state.settings.reduceMotion && state.settings.interfaceEffects !== false && !matchMedia('(prefers-reduced-motion: reduce)').matches;
function clearLight(){clearTimeout(timer);timer=null;lastColor=null;root.removeAttribute('data-rev5-light');}
function sample(){
  timer=null;
  if(!motion() || state.settings.dynamicLighting!==true){clearLight();return;}
  const v=document.querySelector('.custom-trailer.show') || (wallpaper?.classList.contains('show') ? wallpaper : null);
  if(v!==lastVideo){sampleFailures=0;lastVideo=v;lastColor=null;canvas=null;ctx=null;}
  if(v && !v.paused && !v.seeking && v.readyState>=2 && sampleFailures<3){
    try{
      canvas ||= document.createElement('canvas');canvas.width=16;canvas.height=9;ctx ||= canvas.getContext('2d',{willReadFrequently:true});
      ctx.drawImage(v,0,0,16,9);const p=ctx.getImageData(0,0,16,9).data;
      let r=0,g=0,b=0,w=0;
      for(let i=0;i<p.length;i+=4){const k=.2+(Math.max(p[i],p[i+1],p[i+2])-Math.min(p[i],p[i+1],p[i+2]))/255;r+=p[i]*k;g+=p[i+1]*k;b+=p[i+2]*k;w+=k;}
      const col=[r/w,g/w,b/w].map(n=>Math.round(n));lastColor=lastColor?col.map((n,i)=>Math.round(.55*lastColor[i]+.45*n)):col;
      root.style.setProperty('--rev5-video-rgb',lastColor.join(' '));root.dataset.rev5Light='on';
    }catch{sampleFailures++;root.removeAttribute('data-rev5-light');}
  }else root.removeAttribute('data-rev5-light');
  // Only sample during a visible moving scene. Video events restart this when needed.
  if(v && !v.paused && sampleFailures<3) timer=setTimeout(sample,root.dataset.performance==='quality'?330:600);
}
function light(){if(timer==null)sample();}
function removeWallpaper(){if(wallpaper){delete root.dataset.rev5Wallpaper;window.dispatchEvent(new Event('rev5-wallpaper'));wallpaper.pause();wallpaper.removeAttribute('src');wallpaper.load();wallpaper.remove();wallpaper=null;}wallpaperKey=null;}
function syncWallpaper(){
  const key=state.settings.wallpaperEnabled===true && state.settings.wallpaperFile;
  const hero=document.getElementById('hero-bg');
  const allowed=typeof key==='string' && /^wallpaper-\d+\.(mp4|webm)$/.test(key) && !state.settings.reduceMotion && root.dataset.performance!=='performance' && !hero?.classList.contains('has-image') && !document.querySelector('.custom-trailer') && !!document.querySelector('.view.active');
  if(!allowed){removeWallpaper();return;}
  if(!live()){
    if(managedLauncherEffects(state)&&wallpaperKey===key&&wallpaper){if(!wallpaper.paused)wallpaper.pause();return;}
    removeWallpaper();return;
  }
  if(wallpaperKey===key){if(wallpaper.paused)wallpaper.play().catch(()=>{});return;}
  removeWallpaper(); const v=document.createElement('video');wallpaper=v;wallpaperKey=key;
  v.className='rev5-wallpaper';v.muted=true;v.loop=true;v.playsInline=true;v.preload='metadata';v.crossOrigin='anonymous';
  v.addEventListener('playing',()=>{if(wallpaper===v){if(!live()){v.pause();return;}v.classList.add('show');root.dataset.rev5Wallpaper='on';window.dispatchEvent(new Event('rev5-wallpaper'));light();}});
  v.addEventListener('error',()=>{if(wallpaper!==v || !v.error)return;if(v.crossOrigin){v.removeAttribute('crossorigin');v.load();if(live())v.play().catch(()=>{});return;}v.classList.remove('show');delete root.dataset.rev5Wallpaper;window.dispatchEvent(new Event('rev5-wallpaper'));});
  document.getElementById('app').insertBefore(v,hero);v.src=window.appUrl('app://art/custom-wallpaper/'+key);v.play().catch(()=>{});
}
function sync(){
  root.dataset.rev5Idle=live()?'no':'yes';
  syncWallpaper();if(!motion() || state.settings.dynamicLighting!==true)clearLight();else light();
}
export function installRev5(){
  const app=document.getElementById('app');if(!app)return;
  const hero=document.getElementById('hero-bg');const lightLayer=document.createElement('div');lightLayer.className='rev5-light';lightLayer.setAttribute('aria-hidden','true');app.insertBefore(lightLayer,document.getElementById('views'));
  const scene=new MutationObserver(()=>{clearTimeout(idleTimer);idleTimer=setTimeout(sync,100);});
  scene.observe(hero,{attributes:true,attributeFilter:['class'],childList:true});
  document.addEventListener('playing',light,true);document.addEventListener('pause',light,true);
  document.addEventListener('visibilitychange',sync);
  for(const e of ['settings','window','running','sleep'])on(e,sync);
  window.addEventListener('rev5-route',sync);window.addEventListener('custom-render',sync);sync();
}
