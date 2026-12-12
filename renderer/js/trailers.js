// Game trailer layer, independent of artwork wipes. No external page or iframe.
import { state, api, on, emit, findGame, pushNotification } from './state.js';
import {t} from './i18n.js';
import {launcherEffectsAllowed,managedLauncherEffects} from './effectsLifecycle.js';
let selected = null, ready = false, held = false, paused = false, timer = 0, revision = 0, video = null, failed = new Set();
let outgoing=null,outgoingTimer=0,resumeVideo=null,deferredVideo=null;
const cached = new Map(), attempted = new Map();
let activeJob=null, cachePromise=null, queueTimer=0, foregroundPending=false;
const signature=g=>JSON.stringify([g.id,g.name,g.trailer||null,g.trailerRevision||0,g.customProfile?.trailerQuality??state.settings.trailerQuality,g.customProfile?.performanceMode??state.settings.performanceMode]);
const cacheFor=g=>{const c=g&&cached.get(g.id);return c&&c.signature===signature(g)?c.result:null;};
const eligible=g=>g&&g.trailer?.mode!=="off"&&((g.trailer?.mode&&g.trailer.mode!=="auto")||state.settings.trailerAuto!==false);
function downloadAllowed(){return ready&&!isPaused()&&!held&&!state.settings.maxPerformance&&state.settings.trailerEnabled!==false&&state.window.focused!==false&&!document.hidden&&!state.asleep&&!state.running.size;}
async function refreshCached(){
  if(cachePromise)return cachePromise;
  if(!api.trailerCached)return;
  const snapshot=new Map(state.games.map(g=>[g.id,signature(g)]));
  cachePromise=Promise.resolve().then(()=>api.trailerCached()).then(items=>{
    if(!Array.isArray(items))return;
    for(const [id,sig] of snapshot){const g=findGame(id);if(g&&signature(g)===sig)cached.delete(id);}
    for(const item of items){const g=findGame(item.id);if(g&&snapshot.get(item.id)===signature(g)&&item.url)cached.set(item.id,{signature:signature(g),result:item});}
  }).catch(()=>{}).finally(()=>{cachePromise=null;});
  return cachePromise;
}
function cancelJob(){const j=activeJob;if(j&&!j.cancelled){j.cancelled=true;api.trailerCancel?.(j.token).catch(()=>{});}}
function startJob(game,background=false){
  const sig=signature(game);
  if(activeJob)return activeJob.signature===sig&&!activeJob.cancelled?activeJob:null;
  const job={signature:sig,background,token:`r10-${Date.now()}-${Math.random().toString(36).slice(2)}`,cancelled:false};
  activeJob=job;
  job.promise=Promise.resolve().then(()=>api.trailerFind(game.id,job.token)).then(result=>{
    if(result?.url&&!job.cancelled&&findGame(game.id)&&signature(findGame(game.id))===sig){cached.set(game.id,{signature:sig,result});attempted.delete(sig);}
    else if(!job.cancelled)attempted.set(sig,Date.now()+30*60*1000);
    return result;
  },error=>{if(!job.cancelled)attempted.set(sig,Date.now()+30*60*1000);throw error;}).finally(()=>{
    if(activeJob===job)activeJob=null;
    scheduleQueue();
  });
  // Background requests may have no foreground listener.
  job.promise.catch(()=>{});
  return job;
}
function scheduleQueue(delay=1800){clearTimeout(queueTimer);if(!downloadAllowed()||state.settings.trailerPrefetch===false)return;queueTimer=setTimeout(pumpQueue,delay);}
async function pumpQueue(){
  if(!downloadAllowed()||state.settings.trailerPrefetch===false||activeJob||foregroundPending)return;
  await refreshCached();
  if(!downloadAllowed()||state.settings.trailerPrefetch===false||activeJob||foregroundPending)return;
  const order=[findGame(selected?.id),...state.games].filter(Boolean);
  const g=order.find(g=>eligible(g)&&!cacheFor(g)&&!(attempted.get(signature(g))>Date.now()));
  if(g)startJob(g,true);else scheduleQueue(60000);
}

function dropOutgoing(){clearTimeout(outgoingTimer);if(outgoing){outgoing.pause();outgoing.removeAttribute("src");outgoing.load();outgoing.remove();outgoing=null;}}
let loadingKey = null, currentKey = null, audible = false, fadeFrame = 0, fadeVideo = null, fadeTarget = 0;
const info = new Map();
let request=null, status=null, playbackTimer=0, streaming=false, retries=new Map(), retryUntil=0;
function showStatus(message,percent=null){
  if(!message){status?.remove();status=null;return;}
  if(!status){status=document.createElement('div');status.className='rev6-trailer-status';status.setAttribute('role','status');document.getElementById('app')?.append(status);}
  status.textContent=message;
  if(percent!==null){const bar=document.createElement('progress');bar.max=100;bar.value=percent;status.append(bar);}
}
function removeVideo(){resumeVideo=null;clearTimeout(playbackTimer);cancelAnimationFrame(fadeFrame);fadeFrame=0;fadeVideo=null;if(video){const old=video;video=null;old.pause();old.removeAttribute('src');old.load();old.remove();}streaming=false;setAudible(false);}
function failure(key,game,error){
  const msg=String(error?.message||error||t('Trailer unavailable')).slice(0,240);
  if(/playback failed|timed out/i.test(msg))cached.delete(game.id);
  const n=retries.get(key)||0;
  if(n<1 && allowed() && !/not installed|isn’t installed|No matching trailer|No high-quality trailer|500 MB|Choose an MP4/i.test(msg)){
    retries.set(key,n+1);clear();retryUntil=Date.now()+3000;showStatus(t('Retrying trailer…'));timer=setTimeout(update,3000);return;
  }
  failed.add(key);clear();showStatus(t('Trailer unavailable'));pushNotification({title:t('Background Trailer'),body:`${game.name}: ${t(msg)}`,error:true,icon:'info',kind:'game',gameId:game.id});
}
export function trailerInfo(id) { return info.get(id); }
function setAudible(v) { if (v !== audible) { audible = v; emit('trailer-audio', v); } }
function clear(keepFrame=false) {
  ++revision;deferredVideo=null;retryUntil=0;clearTimeout(timer);request=null;loadingKey=null;currentKey=null;foregroundPending=false;
  if(keepFrame&&video?.classList.contains("show")){
    dropOutgoing();outgoing=video;video=null;outgoing.pause();outgoing.muted=true;outgoing.classList.add("rev9-outgoing");outgoingTimer=setTimeout(dropOutgoing,850);
  }else if(!keepFrame){dropOutgoing();}
  removeVideo();showStatus(null);
}
const parkManaged=()=>managedLauncherEffects(state)&&(held||!launcherEffectsAllowed(state,document.hidden));
const isPaused=()=>paused||parkManaged();
let parked=false;
function allowed(){
  return !!api.trailerFind&&ready&&selected&&!state.settings.maxPerformance&&state.settings.trailerEnabled!==false&&
    (managedLauncherEffects(state)||(!held&&launcherEffectsAllowed(state,document.hidden)));
}
function syncAudio() {
  if (!video) return;
  const target=Math.max(0,Math.min(1,(findGame(selected?.id)?.customProfile?.trailerVolume ?? state.settings.trailerVolume ?? 50)/100));
  const v=video;const tracks=v.audioTracks;const has=tracks ? tracks.length>0 : (v.webkitAudioDecodedByteCount===undefined || v.webkitAudioDecodedByteCount>0);
  v.muted=target===0;setAudible(!v.paused && target>0 && has);
  if(fadeVideo===v && fadeTarget===target) return;
  cancelAnimationFrame(fadeFrame);fadeFrame=0;
  const start=fadeVideo===v?v.volume:0;fadeVideo=v;fadeTarget=target;
  const ms=state.settings.audioCrossfade!==false?Math.max(0,Math.min(2000,Number(state.settings.crossfadeMs??500)||0)):0;
  if(!ms || !target){v.volume=target;return;}
  v.volume=start;const t=performance.now();
  const tick=now=>{if(video!==v)return;const k=Math.min(1,(now-t)/ms);v.volume=start+(target-start)*k;if(k<1)fadeFrame=requestAnimationFrame(tick);else fadeFrame=0;};
  fadeFrame=requestAnimationFrame(tick);
}
function freezeVideo(){
  if(!video)return;
  video.classList.add('rev15-menu-paused');
  if(!video.paused)video.pause();
  setAudible(false);
}
function playResult(result,game,key,preview=false){
  if(isPaused()){deferredVideo={result,game,key,preview};return;}

  const root=document.getElementById('hero-bg');if(!root)return;
  // Retain position when the high-quality local file replaces a working preview.
  const offset=streaming&&video?video.currentTime:0;
  removeVideo();
  const v=document.createElement('video');video=v;streaming=preview;if(!preview)currentKey=key;
  v.className='custom-trailer';v.dataset.intro=game.trailerTrim?.intro||'fade';v.dataset.outro=game.trailerTrim?.outro||'none';v.loop=false;v.playsInline=true;v.preload='auto';v.muted=true;
  if(!preview)v.crossOrigin='anonymous';
  let start=0,end=Infinity,initialized=false,fallback=false;
  const abort=error=>{if(v!==video)return;if(preview){removeVideo();return;}failure(key,game,error);};
  const startTimeout=()=>{clearTimeout(playbackTimer);playbackTimer=setTimeout(()=>abort(t('Trailer playback timed out')),15000);};
  resumeVideo=()=>{
    if(v!==video||isPaused()||!initialized||!v.paused)return;
    v.classList.remove('rev15-menu-paused');
    if(!v.classList.contains('show'))startTimeout();
    v.play().catch(e=>{if(!isPaused()||e?.name!=='AbortError')abort(e);});
  };
  startTimeout();
  v.addEventListener('loadedmetadata',()=>{
    if(v!==video)return;const duration=Number.isFinite(v.duration)?v.duration:300;
    start=Math.max(0,Math.min(Math.max(0,duration-.5),Number(game.trailerTrim?.start ?? (state.settings.trailerSkipBlack!==false?result.autoStart:0))||0));
    end=game.trailerTrim?.end==null?duration:Math.min(duration,Math.max(start+.25,Number(game.trailerTrim.end)||duration));
    if(!preview)info.set(game.id,{url:result.url,width:v.videoWidth,height:v.videoHeight,duration,autoStart:result.autoStart||0});
    const seek=offset>start&&offset<end-.3?offset:start;if(seek>.05)v.currentTime=seek;
    initialized=true;if(!isPaused())resumeVideo?.();
  });
  const reveal=()=>{if(v===video&&!isPaused()&&initialized&&v.readyState>=2&&!v.seeking&&!v.paused&&v.currentTime>=start-.1){clearTimeout(playbackTimer);const first=!v.classList.contains('show');v.classList.add('show');if(first&&outgoing){const old=outgoing;clearTimeout(outgoingTimer);outgoingTimer=setTimeout(()=>{if(outgoing===old)dropOutgoing();},650);}syncAudio();if(!preview){retries.delete(key);showStatus(null);}}};
  const frameReveal=()=>{if(v!==video)return;if(isPaused()){freezeVideo();return;}if(typeof v.requestVideoFrameCallback==='function')v.requestVideoFrameCallback(reveal);else reveal();};
  v.addEventListener('playing',frameReveal);v.addEventListener('seeked',frameReveal);
  const restart=()=>{if(v!==video||isPaused())return;v.currentTime=start;v.play().catch(e=>{if(!isPaused()||e?.name!=='AbortError')abort(e);});};
  v.addEventListener('ended',restart);v.addEventListener('timeupdate',()=>{if(v===video&&!isPaused()&&initialized){if(v.currentTime>=end-.04){v.classList.remove('rev9-ending');restart();}else v.classList.toggle('rev9-ending',v.dataset.outro!=='none'&&end-v.currentTime<.65);reveal();}});
  v.addEventListener('pause',()=>{if(v===video)setAudible(false);});
  v.addEventListener('error',()=>{if(v!==video||!v.error)return;if(!preview&&!fallback&&v.crossOrigin){fallback=true;v.removeAttribute('crossorigin');v.load();return;}abort(`${t('Trailer playback failed')} (${v.error.code})`);});
  root.insertBefore(v,root.querySelector('.hero-scrim'));v.src=window.appUrl(result.url);v.load();
}
function update(){
  // Keep the decoded frame and playback time, but run no video while the
  // fullscreen launcher is parked. Old Stay-mode focus behavior is unchanged.
  if(isPaused()&&allowed()){
    const game=findGame(selected.id)||selected;
    if(eligible(game)){
      parked=true;
      clearTimeout(queueTimer);clearTimeout(playbackTimer);
      cancelAnimationFrame(fadeFrame);fadeFrame=0;fadeVideo=null;
      if(parkManaged()&&activeJob?.background&&!request)cancelJob();
      freezeVideo();return;
    }
  }
  if(parked){
    parked=false;
    if(allowed()&&eligible(findGame(selected.id)||selected)){
      const next=deferredVideo;deferredVideo=null;
      if(next&&next.game.id===selected.id)playResult(next.result,next.game,next.key,next.preview);
      else resumeVideo?.();
    }
  }
  if(!downloadAllowed()||(activeJob&&!state.games.some(g=>eligible(g)&&signature(g)===activeJob.signature))||(state.settings.trailerPrefetch===false&&activeJob?.background&&!request))cancelJob();
  scheduleQueue();
  if(!allowed()){clear();return;}
  const game=findGame(selected.id)||selected;
  if(!eligible(game)){clear();return;}
  const key=JSON.stringify([signature(game),game.trailerTrim||null,state.settings.trailerSkipBlack,state.settings.trailerDelay,state.settings.trailerInstantPreview]);
  if(key===currentKey){syncAudio();return;}if(key===loadingKey||Date.now()<retryUntil)return;
  clear(!!cacheFor(game));if(failed.has(key)){dropOutgoing();showStatus(t('Trailer unavailable'));return;}
  loadingKey=key;foregroundPending=true;const my=revision;
  const local=cacheFor(game);
  timer=setTimeout(async()=>{
    if(my!==revision||!allowed())return;
    try{
      if(!cacheFor(game))await refreshCached();
      if(my!==revision||!allowed())return;
      let result=cacheFor(game);
      if(!result){
        dropOutgoing();
        if(!downloadAllowed()){loadingKey=null;foregroundPending=false;return;}
        showStatus(t('Preparing trailer…'));
        // Do not restart a partly downloaded background trailer just because the user moved.
        // Cached games can still play immediately while that download finishes.
        while(activeJob&&(activeJob.signature!==signature(game)||activeJob.cancelled)){
          await activeJob.promise.catch(()=>{});
          if(my!==revision||!allowed())return;
        }
        result=cacheFor(game);
        if(!result){if(!downloadAllowed()){loadingKey=null;foregroundPending=false;return;}const j=startJob(game);if(!j)throw new Error(t('Trailer unavailable'));request=j.token;result=await j.promise;}
      }
      if(my!==revision||!allowed())return;
      request=null;loadingKey=null;foregroundPending=false;
      if(!result?.url){failure(key,game,t('Trailer unavailable'));return;}
      playResult(result,game,key);
    }catch(e){if(my===revision&&allowed()){foregroundPending=false;failure(key,game,e);}}
    finally{scheduleQueue();}
  },local?Math.min(120,Math.max(0,Number(state.settings.trailerDelay??1250))):Math.max(0,Math.min(10000,Number.isFinite(Number(state.settings.trailerDelay))?Number(state.settings.trailerDelay):1250)));
}
api.on('trailer:status',event=>{
  if(!request||event?.request!==request||!allowed())return;
  const phase=event.phase,detail=event.detail;
  if(phase==='stream'){
    try{const u=new URL(detail);if(u.protocol==='https:'&&(u.hostname==='googlevideo.com'||u.hostname.endsWith('.googlevideo.com')))playResult({url:detail,autoStart:0},findGame(selected.id)||selected,loadingKey,true);}catch{}
  }else if(phase==='download')showStatus(t('Downloading trailer…')+(typeof detail==='number'?` ${Math.round(detail)}%`:''),typeof detail==='number'?detail:null);
  else showStatus(t(({waiting:'Preparing trailer…',searching:'Finding trailer…',preview:'Preparing preview…',analyzing:'Analyzing trailer…'})[phase]||'Preparing trailer…'));
});
export function trailerFocus(game) { const before=selected?.id; selected=game; if(before!==game?.id){failed.clear();retries.clear();retryUntil=0;clear(!!cacheFor(game)&&eligible(game)&&state.settings.trailerEnabled!==false);} update(); }
export function trailerConditions(c) { if (ready === !!c.ready) return; ready=!!c.ready; update(); }
export function trailerHold(v) {held=!!v;update();}
export function trailerPause(v) {
  v=!!v;if(paused===v)return;
  paused=v;
  update();
}
export function trailerChanged() {cached.clear();attempted.clear();if(selected){info.delete(selected.id);if(activeJob?.signature===signature(selected))cancelJob();}failed.clear();retries.clear();retryUntil=0;clear();update();}
for (const event of ['window','running','sleep','games','settings']) on(event, (k)=>{if(event==='settings' && ( (k===null||['trailerEnabled','trailerAuto','trailerQuality','performanceMode','trailerSkipBlack','trailerDelay','trailerInstantPreview','trailerPrefetch'].includes(k)))){failed.clear();retries.clear();}update();});
api.on('ytdlp:state', (s)=>{ if(s?.installed){failed.clear();attempted.clear();update();} });
document.addEventListener('visibilitychange',update);
// Prime cached inventory after startup and library changes; also validate after cache deletion.
on('games',()=>{refreshCached().then(()=>scheduleQueue());});
on('settings',()=>scheduleQueue());
