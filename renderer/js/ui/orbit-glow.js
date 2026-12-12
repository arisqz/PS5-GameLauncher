// Orbit Glow 2.0, Windows launcher adapter. See LICENSE.
import {EffectClock} from '../effectsLifecycle.js';
export const ORBIT_GLOW_VERSION="2.0";
const root=()=>document.documentElement;
const clamp = (n,a,b)=>Math.min(b,Math.max(a,n));
export const trailDuration = value => Number.isFinite(Number(value)) && value != null ? clamp(Number(value),150,1800) : 650;
// Neutral bright core; tint the halo but keep contrast even on nearly white artwork.
export function lightProfile(rgb, autoTone=true, intensity=1) {
  const c = rgb.map(n=>clamp(Number(n)||0,0,255));
  const lum=(c[0]*.2126+c[1]*.7152+c[2]*.0722)/255;
  const mx=Math.max(...c), mn=Math.min(...c), sat=mx-mn;
  const tone = autoTone && sat>12 ? c.map(n=>Math.round(125+130*(n-mn)/Math.max(1,sat))) : [235,243,255];
  return {tone:tone.join(' '),opacity:clamp((.86+.14*lum)*intensity,0,1),rim:clamp((lum-.15)*.85,0,.6),shake:.8+1.5*lum,lum};
}
export function samplePixels(data) {
  let r=0,g=0,b=0,w=0;
  for(let i=0;i<data.length;i+=4){if(data[i+3]===0)continue;const k=1+(Math.max(data[i],data[i+1],data[i+2])-Math.min(data[i],data[i+1],data[i+2]))/255;r+=data[i]*k;g+=data[i+1]*k;b+=data[i+2]*k;w+=k;}
  return w?[r/w,g/w,b/w]:null;
}
// A second weighted hue is sampled from the same tiny artwork readback.
export function samplePalette(data){
  const primary=samplePixels(data);if(!primary)return null;
  let best=null,bestScore=-1;
  for(let i=0;i<data.length;i+=4){if(!data[i+3])continue;
    const c=[data[i],data[i+1],data[i+2]],sat=Math.max(...c)-Math.min(...c);
    const score=Math.hypot(...c.map((v,j)=>v-primary[j]))*(.25+sat/255)*(data[i+3]/255);
    if(score>bestScore){bestScore=score;best=c;}
  }
  return [primary,bestScore>15?best:primary];
}
const num=(v,f,a,b)=>Number.isFinite(Number(v))&&v!==null&&v!==''?clamp(Number(v),a,b):f;
export function renderSettings(options={},device={},idle=0,load=1){
  const manual=options.qualityMode==='manual';
  const max=Math.round(num(options.particleCount,320,16,320));
  const memory=device.memory||0,cores=device.cores||0;
  const factor=memory&&memory<=2||cores&&cores<=2?.35:memory&&memory<=4||cores&&cores<=4?.6:memory>=8&&cores>=8?1:.8;
  const adaptive=options.adaptiveRendering!==false&&!manual;
  const quality=adaptive?clamp(factor*load,.25,1):1;
  const fpsMax=num(options.maxFps,120,15,120);
  const dynamic=options.dynamicFps!==false&&!manual&&(options.fps===undefined||options.fps==='adaptive');
  const fps=dynamic?Math.min(fpsMax,idle>8000?30:idle>1500?60:120,quality<.5?60:120):num(options.fps,manual?60:fpsMax,15,120);
  return {particleCount:Math.max(16,Math.round(max*quality)),fps,dpr:num(options.maxDpr,manual?1.5:quality<.5?1:quality<.85?1.25:1.5,.5,3),mode:manual?'manual':'auto'};
}
export const TINT_TRANSITION_MS=360;
const VIDEO_SAMPLE_MS=180;
export function historyIndex(history,cutoff){
  let lo=0,hi=history.length-1;
  while(lo<hi){const mid=(lo+hi)>>>1;if(history[mid].ms>cutoff)lo=mid+1;else hi=mid;}
  return lo;
}
// The trail follows the recorded route, not a straight vector pointed at the
// current focus. Interpolate adjacent samples so low FPS doesn't make it hop.
export function sampleTrailHistory(history,cutoff,out={}){
  const i=historyIndex(history,cutoff),older=history[i],newer=history[Math.max(0,i-1)];
  if(!older){out.x=out.y=out.nx=out.ny=0;return out;}
  const f=clamp((cutoff-older.ms)/(newer.ms-older.ms||1),0,1);
  out.x=mix(older.x,newer.x,f);out.y=mix(older.y,newer.y,f);
  const before=history[Math.min(history.length-1,i+1)],after=history[Math.max(0,i-2)];
  const dx=after.x-before.x,dy=after.y-before.y,len=Math.hypot(dx,dy)||1;
  out.nx=-dy/len;out.ny=dx/len;return out;
}
export function cometSpark(history,ms,span,p,t,out={}){
  const age=clamp(p.lag,0,1)**1.33;
  sampleTrailHistory(history,ms-age*span,out);
  // Irregular crosswind, with most visible sparks packed near the head.
  const fan=1.45+8.6*age**.66;
  const bias=.65*Math.sin(p.seed*1.71)+.35*Math.sin(t*(1.08+p.rate)+p.phase);
  const lateral=fan*bias;
  out.x+=out.nx*lateral;out.y+=out.ny*lateral;
  const tail=1-age;
  out.opacity=(.04+.96*tail*tail)*(.78+.22*Math.sin(p.seed*2.39+t*2.4)**2);
  out.size=.40+.60*tail;return out;
}
// Ease into contour lock only when the travelling core is close enough.
export function contourCapture(distance,travel){
  const near=1-clamp((distance-1.5)/27,0,1),arrival=clamp((travel-.14)/.58,0,1);
  return near*near*(3-2*near)*arrival*arrival*(3-2*arrival);
}
export function coverUv(rect,sw,sh,x,y,positionY=.5){
  const scale=Math.max(rect.width/Math.max(1,sw),rect.height/Math.max(1,sh));
  const w=sw*scale,h=sh*scale;
  return [clamp((x-rect.left+(w-rect.width)*.5)/Math.max(1,w),0,1),
    clamp((y-rect.top+(h-rect.height)*positionY)/Math.max(1,h),0,1)];
}
export function atlasColor(atlas,u,v){
  const {w,h,data}=atlas;
  const x=clamp(u*w-.5,0,w-1),y=clamp(v*h-.5,0,h-1);
  const a=Math.floor(x),b=Math.floor(y),right=Math.min(w-1,a+1),down=Math.min(h-1,b+1);
  return [0,1,2].map(c=>Math.round(mix(
    mix(data[(b*w+a)*4+c],data[(b*w+right)*4+c],x-a),
    mix(data[(down*w+a)*4+c],data[(down*w+right)*4+c],x-a),y-b)));
}
export function frameBudget(mode,limit){
  const explicit=Number(limit);
  const automatic=mode==='quality'?0:1000/120;
  return Math.max(automatic,Number.isFinite(explicit)&&explicit>0?explicit:0);
}
const tintArray=p=>p.tone.split(' ').map(Number);
const mix=(a,b,t)=>a+(b-a)*t;
export function blendLightProfiles(from,to,elapsed,duration=TINT_TRANSITION_MS) {
  const t=clamp(elapsed/duration,0,1), easing=1-(1-t)*(1-t);
  if(t===0)return from;
  if(t===1)return to;
  const a=from.channels??tintArray(from), b=to.channels??tintArray(to);
  const channels=a.map((n,i)=>mix(n,b[i],easing));
  const sa=(from.secondary||from.tone).split(' ').map(Number),sb=(to.secondary||to.tone).split(' ').map(Number);
  return {channels,tone:channels.map(Math.round).join(' '),secondary:sa.map((v,i)=>Math.round(mix(v,sb[i],easing))).join(' '),opacity:mix(from.opacity,to.opacity,easing),
    rim:mix(from.rim,to.rim,easing),shake:mix(from.shake,to.shake,easing),lum:mix(from.lum,to.lum,easing)};
}
// Build an exterior-only orbit from sampled outlines. Resolve holes before
// tracing edges so an inner circle or hole doesn't hide sparks inside an icon.
export function buildOuterIconLoops(samples,gap=5){
  const valid=samples.filter(p=>Number.isFinite(p.x)&&Number.isFinite(p.y));
  if(!valid.length)return [];
  gap=num(gap,5,2,18);
  let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity,pad=gap+3;
  for(const p of valid){x0=Math.min(x0,p.x);y0=Math.min(y0,p.y);x1=Math.max(x1,p.x);y1=Math.max(y1,p.y);pad=Math.max(pad,gap+num(p.stroke,0,0,10)+3);}
  const step=Math.max(.8,(Math.max(x1-x0,y1-y0)+2*pad)/92);
  x0-=pad+step;y0-=pad+step;
  const w=Math.ceil((x1+pad-x0)/step)+2,h=Math.ceil((y1+pad-y0)/step)+2,solid=new Uint8Array(w*h);
  for(const p of valid){
    const x=(p.x-x0)/step,y=(p.y-y0)/step,rad=(gap+num(p.stroke,0,0,10))/step,rad2=rad*rad;
    for(let j=Math.max(1,Math.floor(y-rad));j<=Math.min(h-2,Math.ceil(y+rad));j++){
      for(let i=Math.max(1,Math.floor(x-rad));i<=Math.min(w-2,Math.ceil(x+rad));i++)
        if((i+.5-x)**2+(j+.5-y)**2<=rad2)solid[j*w+i]=1;
    }
  }
  const outside=new Uint8Array(w*h),queue=new Int32Array(w*h);let head=0,tail=1;
  outside[0]=1;
  const push=k=>{if(!outside[k]&&!solid[k]){outside[k]=1;queue[tail++]=k;}};
  while(head<tail){
    const k=queue[head++],x=k%w,y=(k/w)|0;
    if(x)push(k-1);if(x<w-1)push(k+1);
    if(y)push(k-w);if(y<h-1)push(k+w);
  }
  const stride=w+1,edges=[],byStart=new Map();
  const edge=(a,b,x,y,nx,ny)=>{const e={a,b,x:x0+x*step,y:y0+y*step,nx,ny,used:false};edges.push(e);if(!byStart.has(a))byStart.set(a,[]);byStart.get(a).push(e);};
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
    const i=y*w+x,k=y*stride+x;if(!solid[i])continue;
    if(outside[i-w])edge(k,k+1,x+.5,y,0,-1);
    if(outside[i+1])edge(k+1,k+stride+1,x+1,y+.5,1,0);
    if(outside[i+w])edge(k+stride+1,k+stride,x+.5,y+1,0,1);
    if(outside[i-1])edge(k+stride,k,x,y+.5,-1,0);
  }
  const loops=[];
  for(const first of edges){
    if(first.used)continue;
    const loop=[];let e=first;
    while(e&&!e.used){e.used=true;loop.push({x:e.x,y:e.y,nx:e.nx,ny:e.ny});if(e.b===first.a)break;e=byStart.get(e.b)?.find(c=>!c.used);}
    if(loop.length>=8)loops.push(loop);
  }
  return loops.sort((a,b)=>b.length-a.length);
}
const cross=(a,b)=>a.x*b.y-a.y*b.x;
const delta=(a,b)=>({x:a.x-b.x,y:a.y-b.y});
const area=ps=>ps.reduce((sum,p,i)=>sum+cross(p,ps[(i+1)%ps.length]),0)/2;
function distanceToSegment(p,a,b){
  const v=delta(b,a),d=delta(p,a),t=clamp((d.x*v.x+d.y*v.y)/(v.x*v.x+v.y*v.y||1),0,1);
  return Math.hypot(d.x-v.x*t,d.y-v.y*t);
}
function containsPoint(ps,p){
  let inside=false;
  for(let i=0,j=ps.length-1;i<ps.length;j=i++){
    const a=ps[j],b=ps[i];if(distanceToSegment(p,a,b)<.28)return true;
    if((a.y>p.y)!==(b.y>p.y)&&p.x<(b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x)inside=!inside;
  }
  return inside;
}
function pruneOutline(points){
  const ps=points.filter((p,i)=>!i||Math.hypot(p.x-points[i-1].x,p.y-points[i-1].y)>.025);
  if(ps.length>2&&Math.hypot(ps[0].x-ps.at(-1).x,ps[0].y-ps.at(-1).y)<.025)ps.pop();
  // Simplify sampled curves without removing visible corners.
  for(let i=0;i<ps.length&&ps.length>3;){
    if(distanceToSegment(ps[i],ps[(i+ps.length-1)%ps.length],ps[(i+1)%ps.length])<.025)ps.splice(i,1);
    else i++;
  }
  return ps;
}
function selfIntersects(ps){
  for(let i=0;i<ps.length;i++)for(let j=i+2;j<ps.length;j++){
    if(!i&&j===ps.length-1)continue;
    const a=ps[i],b=ps[(i+1)%ps.length],c=ps[j],d=ps[(j+1)%ps.length];
    const u=delta(b,a),v=delta(d,c);
    const det=cross(u,v),w=delta(c,a);
    if(Math.abs(det)<1e-7)continue;
    const f=cross(w,v)/det,g=cross(w,u)/det;
    if(f>=0&&f<=1&&g>=0&&g<=1)return true;
  }
  return false;
}
export function buildAngularIconLoop(points,gap=5,stroke=0){
  const ps=pruneOutline(points),sign=Math.sign(area(ps));
  if(ps.length<3||!sign||selfIntersects(ps))return null;
  const norms=ps.map((p,i)=>{const q=delta(ps[(i+1)%ps.length],p),l=Math.hypot(q.x,q.y);return {x:q.y/l*sign,y:-q.x/l*sign};});
  // Reduce clearance for narrow cutouts rather than rounding them away.
  const clearance=Math.min(gap,Math.max(1.2,gap*.55+1));
  for(const factor of [1,.65,.4,.25]){
    const d=stroke+clearance*factor,loop=[];
    ps.forEach((p,i)=>{
      const a=norms[(i+ps.length-1)%ps.length],b=norms[i],dot=a.x*b.x+a.y*b.y,k=d/Math.max(.001,1+dot);
      const q={x:a.x+b.x,y:a.y+b.y},l=Math.hypot(q.x,q.y);
      if(l*k>d*2.5||l<.001){
        loop.push({x:p.x+a.x*d,y:p.y+a.y*d,nx:a.x,ny:a.y},{x:p.x+b.x*d,y:p.y+b.y*d,nx:b.x,ny:b.y});
      }else loop.push({x:p.x+q.x*k,y:p.y+q.y*k,nx:q.x/l,ny:q.y/l});
    });
    // Reject folded offsets and paths that cross back into the visible icon.
    if(Math.sign(area(loop))!==sign||selfIntersects(loop))continue;
    if(loop.some((p,i)=>{const q=loop[(i+1)%loop.length];return [0,.25,.5,.75].some(t=>containsPoint(ps,{x:mix(p.x,q.x,t),y:mix(p.y,q.y,t)}));}))continue;
    return loop.map(p=>({...p,margin:clearance*factor,spreadScale:.45+.55*factor}));
  }
  return null;
}
function cssPolygon(el){
  const value=getComputedStyle(el).clipPath,match=value?.match(/^polygon\((.*)\)$/);
  if(!match)return null;
  const r=el.getBoundingClientRect(),length=(v,edge)=>/^[-+]?(?:\d*\.)?\d+(?:%|px)$/.test(v)?parseFloat(v)*(v.endsWith('%')?edge/100:1):v==='0'?0:NaN;
  const ps=match[1].replace(/^(evenodd|nonzero)\s*,\s*/, '').split(',').map(part=>{
    const [x,y,...rest]=part.trim().split(/\s+/);return {x:rest.length?NaN:r.left+length(x||'',r.width),y:r.top+length(y||'',r.height)};
  });
  return ps.length>=3&&ps.length<=80&&ps.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))?ps:null;
}
// Trace the real painted silhouette of the Search icon. The optional PS5
// glyph is one compound even-odd path; the stock glyph is a circle and stroke.
export function searchSilhouette(canvas,svg,r){
  try {
    const scale=clamp(64/Math.max(r.width,r.height),1,4),pad=4;
    canvas.width=Math.ceil((r.width+2*pad)*scale);canvas.height=Math.ceil((r.height+2*pad)*scale);
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    for(const node of svg.querySelectorAll('path,circle,line')){
      if(node.closest('mask,defs,clipPath'))continue;
      const m=node.getScreenCTM(),style=getComputedStyle(node);
      if(!m||style.visibility==='hidden'||style.display==='none')continue;
      const numAttr=k=>Number(node.getAttribute(k));
      const path=node.localName==='path'?new Path2D(node.getAttribute('d')||''):new Path2D();
      if(node.localName==='circle')path.arc(numAttr('cx'),numAttr('cy'),numAttr('r'),0,2*Math.PI);
      if(node.localName==='line'){path.moveTo(numAttr('x1'),numAttr('y1'));path.lineTo(numAttr('x2'),numAttr('y2'));}
      ctx.setTransform(m.a*scale,m.b*scale,m.c*scale,m.d*scale,(m.e-r.left+pad)*scale,(m.f-r.top+pad)*scale);
      if(style.fill!=='none'){ctx.fillStyle='#fff';ctx.fill(path,style.fillRule==='evenodd'?'evenodd':'nonzero');}
      if(style.stroke!=='none'){
        ctx.strokeStyle='#fff';ctx.lineWidth=parseFloat(style.strokeWidth)||1;
        ctx.lineCap=style.strokeLinecap||'butt';ctx.lineJoin=style.strokeLinejoin||'miter';ctx.stroke(path);
      }
    }
    const w=canvas.width,h=canvas.height,data=ctx.getImageData(0,0,w,h).data;
    const ext=new Uint8Array(w*h),q=new Int32Array(w*h);let i=0,n=1;ext[0]=1;
    const push=k=>{if(!ext[k]&&data[k*4+3]<128){ext[k]=1;q[n++]=k;}};
    while(i<n){const k=q[i++],x=k%w,y=(k/w)|0;if(x)push(k-1);if(x+1<w)push(k+1);if(y)push(k-w);if(y+1<h)push(k+w);}
    const edge=[];
    for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
      const k=y*w+x;if(data[k*4+3]>=128&&(ext[k-1]||ext[k+1]||ext[k-w]||ext[k+w]))edge.push({
        x:r.left-pad+(x+.5)/scale,y:r.top-pad+(y+.5)/scale
      });
    }
    return edge;
  }catch{return [];}
}
function rectangleOrbit(r,gap){
  const points=[];
  const corners=[[r.left-gap,r.top-gap,0,-1],[r.right+gap,r.top-gap,1,0],[r.right+gap,r.bottom+gap,0,1],[r.left-gap,r.bottom+gap,-1,0]];
  for(let k=0;k<4;k++){
    const a=corners[k],b=corners[(k+1)%4];
    for(let i=0;i<24;i++)points.push({x:mix(a[0],b[0],i/24),y:mix(a[1],b[1],i/24),nx:a[2],ny:a[3]});
  }
  return [points];
}

export class OrbitGlow {
  constructor(view, env) {
    this.env=env;this.effectClock=new EffectClock();this.abort=new AbortController();this.unsub=[];const listen=(el,type,fn,opts={})=>el.addEventListener(type,fn,{...opts,signal:this.abort.signal});
    const subscribe=(type,fn)=>{const off=env.on?.(type,fn);if(typeof off==='function')this.unsub.push(off);};
    this.view=view;this.particles=[];this.history=[];this.alpha=0;this.shapeMix=0;this.orbitMix=1;this.cometMix=0;this.lastMove=0;this.lastFrame=0;this.rgb=[40,52,70];this.secondaryRgb=null;this.spriteCache=new Map();this.renderLoad=1;this.lastTune=0;this.lastInput=performance.now();this.drawCost=0;this.lastSample=-Infinity;this.failedVideos=new WeakSet();this.iconContours=new WeakMap();
    this.layer=document.createElement('div');this.layer.className='rev12-light-layer';this.layer.setAttribute('aria-hidden','true');
    this.light=document.createElement('canvas');this.light.className='rev14-particles';this.layer.append(this.light);view.topbar.append(this.layer);
    this.ctx=this.light.getContext('2d');
    this.device={memory:navigator.deviceMemory,cores:navigator.hardwareConcurrency};
    this.reduce=matchMedia('(prefers-reduced-motion: reduce)');listen(this.reduce,'change',()=>this.sync());
    this.resizeObserver=new ResizeObserver(()=>{this.iconContours=new WeakMap();if(this.target&&!this.env.windowPause?.()){this.resize();this.retarget();}});this.resizeObserver.observe(view.topbar);
    // Coalesce mouse events; the RAF runs after the input manager updates its device mode.
    if(!env.externalFocus)listen(view.topbar,'mousemove',e=>{this.pointer={x:e.clientX,y:e.clientY,el:e.target.closest(env.selector||'.tb-tab,.tb-icon')};this.mouseInside=true;this.schedulePointer();},{passive:true});
    if(!env.externalFocus)listen(view.topbar,'mouseleave',()=>{this.mouseInside=false;this.pointer=null;if(!this.env.windowPause?.())this.hide();});
    if(!env.externalFocus)subscribe('device',({device})=>{if(device!=='mouse'){this.mouseInside=false;this.pointer=null;this.focus();}else if(!this.mouseInside)this.hide();});
    for(const e of ['settings','running','window','sleep','overlay'])subscribe(e,()=>this.sync());
    listen(window,'custom-render',()=>this.sync());
    // Queue one reading in the existing render loop when a new hero layer is shown.
    const hero=!env.scene&&document.getElementById('hero-bg');
    if(hero){this.sceneObserver=new MutationObserver(()=>{if(this.target)this.sceneDirty=true;});
      this.sceneObserver.observe(hero,{subtree:true,childList:true,attributes:true,attributeFilter:['class','data-scene-rgb']});}
    listen(window,'rev5-wallpaper',()=>{if(this.target)this.sceneDirty=true;});
    listen(window,'resize',()=>this.sync());
    listen(document,'visibilitychange',()=>this.sync());
  }
  allowed(){
    if(this.destroyed)return false;
    const s=this.env.state.settings;
    const surfaceActive=this.env.surfaceActive?this.env.surfaceActive():(this.env.state.window.focused!==false&&!this.env.state.asleep&&!this.env.overlayCount()&&!(s.gameResourceSaving!==false&&this.env.state.running.size));
    return this.view.active&&!document.hidden&&surfaceActive&&!this.view.el?.classList.contains('hub-deep')&&!this.view.el?.classList.contains('explore-deep')&&s.focusTravel!==false&&s.interfaceEffects!==false&&s.glowEffects!==false&&!s.maxPerformance&&!s.reduceMotion&&root().dataset.performance!=='performance'&&!matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  suspend(){
    this.effectClock.pause(performance.now());
    if(this.raf){cancelAnimationFrame(this.raf);this.raf=0;}
    if(this.frameId){cancelAnimationFrame(this.frameId);this.frameId=0;}
    this.layer.classList.remove('visible');
  }
  resume(){
    if(this.effectClock.pausedAt===null)return false;
    const now=performance.now(),gap=this.effectClock.resume(now);
    for(const prop of ['lastMove','tintStart','travelStart','focusHopAt','burstStart','lastInput','lastTune','nextSceneCheck','lastSample','lastLocalTone','contourRefresh'])if(Number.isFinite(this[prop])&&this[prop]!==0)this[prop]+=gap;
    for(const item of this.history)item.ms+=gap;
    if(!this.target)return false;
    // Keep the old canvas only when the same tab/icon is actually in focus.
    const sameFocus=this.env.mouseActive()?this.mouseInside&&this.view.topbar.matches(':hover'):this.view.zone==='top'&&this.view.topNav.current===this.target.el;
    if(!sameFocus){this.hide(true);return false;}
    this.layer.classList.add('visible');
    this.retargAfterWake=true;
    this.ensureFrame();
    return true;
  }
  sync(){
    if(this.env.windowPause?.()){this.suspend();return;}
    if(!this.allowed()){this.effectClock.resume(performance.now());this.hide(true);return;}
    if(this.resume())return;
    if(this.target){this.tune(performance.now(),true);this.sample(true);this.applyProfile();}
    if(this.mouseInside&&this.env.mouseActive())this.schedulePointer();else if(!this.env.externalFocus)this.focus();
  }
  schedulePointer(){if(this.raf)return;this.raf=requestAnimationFrame(()=>{this.raf=0;if(!this.mouseInside||!this.env.mouseActive()||!this.pointer||!this.allowed())return;const p=this.pointer;this.move(p.el&&this.view.topItems.includes(p.el)?p.el:null,p);});}
  focus(){if(this.env.windowPause?.()){this.suspend();return;}if(!this.allowed()){this.hide(true);return;}if(this.env.mouseActive())return;if(this.view.zone!=='top'){this.hide();return;}const el=this.view.topNav.current;if(el)this.move(el,null);}
  scene(){
    if(this.env.scene)return this.env.scene();
    const hero=document.getElementById('hero-bg');
    const layer=hero?.querySelector('.hero-layer.show.wiping')||hero?.querySelector('.hero-layer.show');
    return hero?.querySelector('.custom-trailer.show:not(.rev9-outgoing)')||layer?.querySelector('video')||
      document.querySelector('.rev5-wallpaper.show')||layer?.querySelector('.hero-img');
  }
  sample(force=false,now=performance.now()){
    if(!this.allowed()||!this.target)return;
    const source=this.scene(),isVideo=source instanceof HTMLVideoElement,tag=source?.dataset?.sceneRgb;
    const same=source===this.sampleSource;
    if(!same){this.videoAtlas=null;this.sceneSourceRect=null;}
    if(source?.sceneAtlas||this.videoAtlas){this.sceneSourceRect=source.getBoundingClientRect?.()??null;this.toneGeometry=this.geometry();}
    if(!force&&same&&(isVideo?now-this.lastSample<VIDEO_SAMPLE_MS:tag===this.sampleRgb&&!this.env.backgroundColor))return;
    this.sampleSource=source;this.sampleRgb=tag;this.lastSample=now;
    // Worker's cached top band for artwork; tiny, rate-limited canvas readback for video.
    let color=tag?tag.split(' ').map(Number):null,secondary=null;
    if(source&&!this.failedVideos.has(source)&&((isVideo&&source.readyState>=2&&!source.seeking&&!source.paused)||(!isVideo&&this.env.scene&&!color))){
      const w=isVideo?source.videoWidth:source.naturalWidth||source.width;
      const h=isVideo?source.videoHeight:source.naturalHeight||source.height;
      if(w&&h)try{
        if(!this.canvas){this.canvas=document.createElement('canvas');this.canvas.width=16;this.canvas.height=9;this.sampleCtx=this.canvas.getContext('2d',{willReadFrequently:true});}
        this.sampleCtx.clearRect(0,0,16,9);this.sampleCtx.drawImage(source,0,0,16,9);
        const data=this.sampleCtx.getImageData(0,0,16,9).data;
        if(isVideo){
          this.videoAtlas={w:16,h:9,sw:w,sh:h,data};
          this.sceneSourceRect=source.getBoundingClientRect?.()??null;this.toneGeometry=this.geometry();
        }
        const palette=samplePalette(data);if(palette){color=palette[0];secondary=palette[1];}
      }catch{this.failedVideos.add(source);this.canvas=null;this.sampleCtx=null;}
    }
    if(this.sampleLocalTone(now,true))return;
    if(!color&&source&&!this.env.scene){
      const art=document.querySelector('.hero-layer.show.wiping .hero-img[data-scene-rgb]')||document.querySelector('.hero-layer.show .hero-img[data-scene-rgb]');
      if(art?.dataset.sceneRgb)color=art.dataset.sceneRgb.split(' ').map(Number);
    }
    if(!color&&this.env.backgroundColor){const c=this.env.backgroundColor();if(Array.isArray(c)&&c.length===3)color=c;}
    // Preserve the current hue while a new scene is loading instead of flashing the default blue.
    if(!color&&source&&this.profile)return;
    if(!color){const accent=getComputedStyle(root()).getPropertyValue('--accent').trim().match(/\d+(?:\.\d+)?/g);color=accent?.length>=3?accent.slice(0,3).map(n=>Number(n)*.32):[40,52,70];}
    if(color.length===3&&color.every(Number.isFinite))this.rgb=color;
    const supplied=this.env.palette?.();
    if(Array.isArray(supplied?.[0])&&supplied[0].length===3&&supplied[0].every(Number.isFinite))this.rgb=supplied[0];
    if(Array.isArray(supplied?.[1])&&supplied[1].length===3&&supplied[1].every(Number.isFinite))secondary=supplied[1];
    // Still artwork commonly provides just one cached tone. Derive a nearby
    // accent without reading or decoding the artwork on the navigation path.
    const [r,g,b]=this.rgb;
    this.secondaryRgb=secondary||[.72*r+.28*b,.72*g+.28*r,.72*b+.28*g];
    this.applyProfile(now);
  }
  sampleLocalTone(now,force=false){
    const source=this.sampleSource,atlas=source?.sceneAtlas||this.videoAtlas,rect=this.sceneSourceRect;
    if(!atlas||!rect||!rect.width||!rect.height||!this.target||this.env.state.settings.adaptiveLightTone===false)return false;
    if(!force&&now-(this.lastLocalTone||0)<28)return true;
    this.lastLocalTone=now;
    const g=this.toneGeometry??this.geometry();if(!g.sx||!g.sy)return false;
    const x=g.r.left+(Number.isFinite(this.x)?this.x:this.target.x)/g.sx;
    const y=g.r.top+(Number.isFinite(this.y)?this.y:this.target.y)/g.sy;
    const align=source.classList?.contains('hero-img')&&!source.parentElement?.classList.contains('still')&&!source.parentElement?.classList.contains('blur-art')? .3:.5;
    const [u,v]=coverUv(rect,atlas.sw,atlas.sh,x,y,align);
    const next=atlasColor(atlas,u,v);
    if(!force&&this.rgb&&next.every((q,i)=>Math.abs(q-this.rgb[i])<3))return true;
    this.rgb=next;
    const [r,gg,b]=next;this.secondaryRgb=[.78*r+.22*b,.78*gg+.22*r,.78*b+.22*gg];
    this.applyProfile(now,true);return true;
  }
  applyProfile(now=performance.now(),local=false){
    const style=getComputedStyle(root());
    const raw=Number(this.env.intensity?.()??(style.getPropertyValue('--rev8-glow')||style.getPropertyValue('--rev5-glow')||1));
    const next=lightProfile(this.rgb,this.env.state.settings.adaptiveLightTone!==false,Number.isFinite(raw)?raw:1);
    const config=this.env.config?.()||{};
    const alt=config.adaptiveMulticolor!==false?lightProfile(this.secondaryRgb||this.rgb,this.env.state.settings.adaptiveLightTone!==false).tone:next.tone;
    next.secondary=alt;
    if(this.profileTarget&&next.secondary===this.profileTarget.secondary&&next.tone===this.profileTarget.tone&&Math.abs(next.opacity-this.profileTarget.opacity)<.001&&Math.abs(next.rim-this.profileTarget.rim)<.001)return;
    this.updateProfile(now);
    this.profileFrom=this.profile;this.profileTarget=next;this.tintStart=now;this.tintDuration=local?155:TINT_TRANSITION_MS;
    this.updateProfile(now);
  }
  updateProfile(now){
    if(!this.profileTarget)return;
    const prev=this.profile, target=this.profileTarget;
    const p=this.profileFrom?blendLightProfiles(this.profileFrom,target,now-this.tintStart,this.tintDuration):target;
    this.profile=p;
    if(p===target)this.profileFrom=null;
    if(p.tone!==prev?.tone||p.secondary!==prev?.secondary){this.layer.style.setProperty('--rev12-tone',p.tone);this.makeSprites(p);}
    if(p.opacity!==prev?.opacity)this.layer.style.setProperty('--rev12-strength',p.opacity);
    if(p.rim!==prev?.rim)this.layer.style.setProperty('--rev12-rim',p.rim);
  }
  // CSS-space coordinates; canvas is bounded to the header plus a small glow margin.
  geometry(){const r=this.view.topbar.getBoundingClientRect(),w=this.view.topbar.clientWidth,h=this.view.topbar.clientHeight;return {r,w,h,sx:w/Math.max(1,r.width),sy:h/Math.max(1,r.height)};}
  resize(){const {w,h}=this.geometry(),pad=48,dpr=Math.min(this.tuning?.dpr??this.env.maxDpr??(root().dataset.performance==='balanced'?1.25:1.5),window.devicePixelRatio||1);if(!w||!h)return;
    if(this.width===w&&this.height===h&&this.dpr===dpr)return;this.width=w;this.height=h;this.dpr=dpr;
    this.light.width=Math.ceil((w+pad*2)*dpr);this.light.height=Math.ceil((h+pad*2)*dpr);
    this.ctx.setTransform(dpr,0,0,dpr,pad*dpr,pad*dpr);
  }
  local(x,y,g){return {x:(x-g.r.left)*g.sx,y:(y-g.r.top)*g.sy};}
  center(el,g){const r=el.getBoundingClientRect();return this.local(r.left+r.width/2,r.top+r.height/2,g);}
  iconContour(loops,g,precise=false,soft=precise){
    let total=0;
    const paths=loops.map(points=>{
      const start=total;let length=0;
      const local=points.map(q=>({...q,...this.local(q.x,q.y,g)}));
      const arcs=local.map((q,i)=>{const next=local[(i+1)%local.length],at=length;length+=Math.hypot(next.x-q.x,next.y-q.y);return at;});
      total+=length;
      return {start,end:total,length,arcs,points:local};
    });
    return {kind:'icon',outer:true,precise,soft,paths,total};
  }
  makeContour(el,g){
    const search=el.dataset.orbitShape==='search';
    const gap=search?2.35:num(this.env.config?.()?.iconGap,5,2,18);
    if(el.dataset.orbitShape==='box')return this.iconContour(rectangleOrbit(el.getBoundingClientRect(),gap),g);
    const svg=el.matches?.('svg')?el:el.querySelector('svg');
    const shape=!el.querySelector('[data-orbit-label]')&&!el.classList.contains('tb-profile')&&!el.hasAttribute('data-orbit-profile');
    if(!svg&&shape&&el.dataset.orbitShape==='auto'){
      const nodes=[el,...el.querySelectorAll('[data-orbit-silhouette]')];
      for(const node of nodes){const ps=cssPolygon(node),loop=ps&&buildAngularIconLoop(ps,gap);if(loop)return this.iconContour([loop],g,true);}
    }
    if(svg&&shape){
      const r=svg.getBoundingClientRect(),cached=this.iconContours.get(svg);
      if(cached?.gap===gap&&Math.abs(cached.w-r.width)<.2&&Math.abs(cached.h-r.height)<.2){
        return this.iconContour(cached.loops.map(loop=>loop.map(q=>({...q,x:r.left+q.x,y:r.top+q.y}))),g,cached.precise,cached.soft);
      }
      if(search&&r.width&&r.height){
        const silhouette=searchSilhouette(this.searchMask??=document.createElement('canvas'),svg,r);
        const outlines=buildOuterIconLoops(silhouette,gap)
          .map(loop=>loop.map(p=>({...p,margin:gap,spreadScale:.53})));
        if(outlines.length){
          this.iconContours.set(svg,{gap,w:r.width,h:r.height,precise:true,soft:true,loops:outlines.map(loop=>loop.map(q=>({...q,x:q.x-r.left,y:q.y-r.top})))});
          return this.iconContour(outlines,g,true,true);
        }
      }
      const samples=[],parts=[];
      for(const path of svg.querySelectorAll('path,circle,rect,line,polyline,polygon,ellipse')){
        if(path.closest('mask,defs,clipPath,symbol'))continue;
        try{
          const len=path.getTotalLength(),m=path.getScreenCTM(),css=getComputedStyle(path);
          if(!m||!len||css.visibility==='hidden'||css.display==='none'||Number(css.opacity)===0||(css.fill==='none'&&css.stroke==='none'))continue;
          const scale=Math.max(Math.hypot(m.a,m.b),Math.hypot(m.c,m.d));
          const stroke=css.stroke==='none'?0:(parseFloat(css.strokeWidth)||0)*(css.vectorEffect==='non-scaling-stroke'?1:scale)*.5;
          const screen=q=>{const v=new DOMPoint(q.x,q.y).matrixTransform(m);return {x:v.x,y:v.y,stroke};};
          const tag=path.localName,d=path.getAttribute('d')||'';
          const moves=(d.match(/[mM]/g)||[]).length;
          // Absolute SVG subpaths can be measured independently, so an inner
          // hole in the same path cannot round the outside contour.
          const split=tag==='path'&&moves>1&&!d.trim().slice(1).includes('m')?d.trim().split(/(?=M)/):[];
          const components=split.length>1&&split.length===moves&&split.length<=16?split.map(d=>{
            const sub=document.createElementNS('http://www.w3.org/2000/svg','path');sub.setAttribute('d',d);
            return {node:sub,d,sublen:sub.getTotalLength(),eligible:true};
          }):[{node:path,d,sublen:len,eligible:moves<=1}];
          for(const {node,d,sublen,eligible} of components){
            if(!sublen)continue;
            const count=Math.min(260,Math.max(16,Math.ceil(sublen*scale/.46)));
            const ps=Array.from({length:count+1},(_,j)=>screen(node.getPointAtLength(j/count*sublen)));
            samples.push(...ps);
            const closed=['polygon','circle','ellipse','rect'].includes(tag)||
              (tag==='path'&&eligible&&(/[zZ]\s*$/.test(d)||css.fill!=='none'||Math.hypot(ps[0].x-ps.at(-1).x,ps[0].y-ps.at(-1).y)<.2));
            if(closed){
              const vertices=tag==='polygon'?Array.from(path.points,screen):pruneOutline(ps);
              parts.push({ps,vertices,stroke,area:Math.abs(area(vertices))});
            }
            if(samples.length>3200)break;
          }
        }catch{/* non-rendered geometry */}
        if(samples.length>3200)break;
      }
      parts.sort((a,b)=>b.area-a.area);
      const main=parts[0];
      const own=main&&new Set(main.ps);
      const singleOutline=main&&main.vertices.length<=260&&samples.every(p=>own.has(p)||containsPoint(main.vertices,p));
      const angular=singleOutline&&buildAngularIconLoop(main.vertices,gap,main.stroke);
      const traced=angular?[angular]:buildOuterIconLoops(samples,gap);
      const loops=traced.length?traced:rectangleOrbit(r,gap),precise=!!angular,soft=!!traced.length;
      if(r.width&&r.height)this.iconContours.set(svg,{gap,w:r.width,h:r.height,precise,soft,loops:loops.map(loop=>loop.map(q=>({...q,x:q.x-r.left,y:q.y-r.top})))});
      return this.iconContour(loops,g,precise,soft);
    }
    const label=el.querySelector('.tb-tab-name.sel'),plain=el.querySelector('.tb-tab-name:not(.sel)');
    const isText=!!el.querySelector('[data-orbit-label]')||el.classList.contains('tb-tab')||(!svg&&!el.classList.contains('tb-profile')&&!el.hasAttribute('data-orbit-profile'));
    const node=el.querySelector('[data-orbit-label]')||(isText?((label&&label.getBoundingClientRect().width&&el.classList.contains('active'))?label:plain||el.querySelector('span')||el):el.querySelector('.tb-avatar,img')||el);
    const r=node.getBoundingClientRect(),c=this.local(r.left+r.width/2,r.top+r.height/2,g),radius=r.height*g.sy/2+5;
    return {kind:isText?'text':'profile',compact:isText&&!!(el.classList.contains('tb-tab')||el.closest('nav,[role=menubar]')||el.hasAttribute('data-orbit-compact')), ...c,half:Math.max(0,(r.width*g.sx-r.height*g.sy)/2),radius};
  }
  contourPoint(c,p,t,along=0){
    if(c.kind==='icon'){
      if(!c.outer){const q=c.points[Math.min(c.points.length-1,Math.floor(p.u*c.points.length))];return {x:q.x+Math.sin(t*3+p.seed)*.85,y:q.y+Math.cos(t*3.5+p.seed)*.85};}
      const slot=p.u*c.total;
      const path=c.paths.find(x=>slot<x.end)||c.paths[c.paths.length-1];
      const {length,arcs,points}=path,n=points.length,d=((slot-path.start+t*length*.085+along)%length+length)%length;
      let k=0,hi=n;
      while(hi-k>1){const mid=(k+hi)>>1;if(arcs[mid]<=d)k=mid;else hi=mid;}
      const f=(d-arcs[k])/((arcs[k+1]??length)-arcs[k]||1);
      const a=points[k],b=points[(k+1)%n],nx=mix(a.nx,b.nx,f),ny=mix(a.ny,b.ny,f),l=Math.hypot(nx,ny)||1;
      return {x:mix(a.x,b.x,f),y:mix(a.y,b.y,f),nx:nx/l,ny:ny/l,margin:mix(a.margin??1,b.margin??1,f),spreadScale:mix(a.spreadScale??.8,b.spreadScale??.8,f)};
    }
    const a=c.radius,b=c.half,L=4*b+Math.PI*2*a;let d=((p.u+t*.07)%1)*L,px,py;
    if(d<2*b){px=-b+d;py=-a;}else if((d-=2*b)<Math.PI*a){const k=-Math.PI/2+d/a;px=b+Math.cos(k)*a;py=Math.sin(k)*a;}else if((d-=Math.PI*a)<2*b){px=b-d;py=a;}else{d-=2*b;const k=Math.PI/2+d/a;px=-b+Math.cos(k)*a;py=Math.sin(k)*a;}
    return {x:c.x+px+Math.sin(t*3+p.seed)*1.3,y:c.y+py+Math.cos(t*3+p.seed)*1.1};
  }
  travellingPoint(c,p,t,spreadScale=1,iconSpread=5,anchor=0){
    // Slide along the existing outline; never shortcut a corner with x/y jitter.
    const along=c.soft?Math.min(iconSpread*.55,3.4)*spreadScale*Math.sin(t*(.9+p.rate)+p.phase):0;
    const q=this.contourPoint(c,p,t,along);
    if(c.kind==='icon'&&c.outer){
      const loosen=.5+.5*Math.sin(t*(1.45+p.rate*.65)+p.phase);
      const band=iconSpread*spreadScale*q.spreadScale;
      const drift=c.soft
        ? Math.max(-Math.max(0,q.margin-1.5),band*((p.lag-.32)*.92+(loosen-.38)*.82))
        : spreadScale*(.5+3.2*loosen*loosen);
      q.x+=q.nx*drift;q.y+=q.ny*drift;
      if(c.soft){
        // Overlapping, slowly moving clusters. Only part of the cloud is
        // luminous at once, avoiding a continuous additive stroke.
        const u=p.u*Math.PI*2;
        const cluster=.5+.5*Math.sin(u*3+t*.84+.65*Math.sin(u*2-t*.97));
        const pulse=.5+.5*Math.sin(t*(1.4+p.rate)+p.phase*2.7);
        q.spark=.12+.88*(.23+.77*cluster*cluster)*pulse*pulse;
      }
    }
    if(c.kind==='text'){
      // Shared bursts loosen the ring; individual phases drift outward and back.
      // Offset in the local outward direction so sparks don't bury the label.
      const edgeX=q.x-clamp(q.x,c.x-c.half,c.x+c.half),edgeY=q.y-c.y;
      const len=Math.hypot(edgeX,edgeY)||1,nx=edgeX/len,ny=edgeY/len;
      const cluster=.5+.5*Math.sin(t*2.25+p.u*Math.PI*4);
      const drift=.5+.5*Math.sin(t*(2.1+p.rate)+p.phase);
      const spread=spreadScale*(c.compact?(1+5.8*cluster*cluster*drift+2*drift):(2+17*cluster*cluster*drift+4*drift));
      const side=spreadScale*(c.compact?(1.3+1.6*cluster):(3+5*cluster))*Math.sin(t*2.9+p.phase);
      q.x+=nx*spread-ny*side;q.y+=ny*spread+nx*side;
    }
    if(this.target){q.x+=(this.x-this.target.x)*(1-anchor);q.y+=(this.y-this.target.y)*(1-anchor);}
    return q;
  }
  makeSprites(profile){
    const cfg=this.env.config?.()||{},quantize=t=>t.split(' ').map(n=>clamp(Math.round(Number(n)/12)*12,0,255)).join(' ');
    const key=cfg.smartCaching===false?profile.tone:quantize(profile.tone),alt=cfg.smartCaching===false?(profile.secondary||profile.tone):quantize(profile.secondary||profile.tone);
    const pair=key+'|'+alt;if(this.spriteKey===pair)return;this.spriteKey=pair;
    const get=tone=>{
      if(cfg.smartCaching!==false&&this.spriteCache.has(tone)){const v=this.spriteCache.get(tone);this.spriteCache.delete(tone);this.spriteCache.set(tone,v);return v;}
      const rgb=tone.split(' ').join(','),blue=tone.split(' ').map(n=>Math.round(n*.55)).join(',');
      const make=(size,stops)=>{const c=document.createElement('canvas');c.width=c.height=size;const ctx=c.getContext('2d'),r=size/2,g=ctx.createRadialGradient(r,r,0,r,r,r);for(const [pos,color] of stops)g.addColorStop(pos,color);ctx.fillStyle=g;ctx.fillRect(0,0,size,size);return c;};
      const v={glow:make(96,[[0,'rgba(247,252,255,1)'],[.18,`rgba(${rgb},.90)`],[.42,`rgba(${rgb},.48)`],[.72,`rgba(${blue},.12)`],[1,'rgba(0,0,0,0)']]),particle:make(32,[[0,'rgba(236,249,255,1)'],[.36,'rgba(236,249,255,.95)'],[.55,`rgba(${rgb},.4)`],[1,'rgba(0,0,0,0)']])};
      if(cfg.smartCaching!==false){this.spriteCache.set(tone,v);if(this.spriteCache.size>32)this.spriteCache.delete(this.spriteCache.keys().next().value);}return v;
    };
    const main=get(key),secondary=alt===key?main:get(alt);this.glowSprite=main.glow;this.particleSprite=main.particle;this.secondaryGlow=secondary.glow;this.secondaryParticle=secondary.particle;
  }
  tune(now=performance.now(),force=false){
    if(!this.env.config)return;
    if(!force&&now-this.lastTune<500)return;
    this.lastTune=now;
    const cfg=this.env.config();
    if(this.drawCost>10)this.renderLoad=Math.max(.4,this.renderLoad-.12);else if(this.drawCost<5)this.renderLoad=Math.min(1,this.renderLoad+.04);
    this.tuning=renderSettings(cfg,this.device,now-this.lastInput,this.renderLoad);
    if(this.target){
      if(this.dpr!==Math.min(this.tuning.dpr,window.devicePixelRatio||1))this.resize();
      this.resizeParticles(this.tuning.particleCount);
    }
  }
  resizeParticles(count){
    count=Math.round(clamp(count,16,320));if(this.particles.length===count)return;
    const p=this.particles;if(p.length>count)p.length=count;
    while(p.length<count)p.push({x:this.x,y:this.y,seed:Math.random()*1000,phase:Math.random()*Math.PI*2,r:.5+Math.random()*.8,orbit:12+Math.random()*17,lag:Math.random(),rate:.23+Math.random()*.4,u:0});
    p.forEach((v,i)=>v.u=i/count);
  }
  glow(x,y,r,a,sprite=this.glowSprite){if(!sprite||a<.005)return;this.ctx.globalAlpha=clamp(a,0,1);this.ctx.drawImage(sprite,x-r,y-r,r*2,r*2);}
  retarget(){if(!this.target)return;const el=this.target.el,p=this.pointer;if(el)this.move(el,null,true);else if(p)this.move(null,p,true);}
  move(el,pointer,force=false){
    if(!this.allowed()||!this.ctx)return;const inputNow=performance.now(),wasIdle=inputNow-this.lastInput>1500;this.lastInput=inputNow;if(wasIdle)this.tune(inputNow,true);if(!force&&el&&this.target?.el===el&&this.env.mouseActive())return;this.resize();const g=this.geometry();if(!g.w||!g.h)return;
    const pos=el?this.center(el,g):pointer?this.local(pointer.x,pointer.y,g):null;if(!pos)return;
    const old=this.target,changed=old?.el!==el,first=!this.particles.length;
    this.target={...pos,el};this.layer.classList.add('visible');
    if(!old||Math.hypot(old.x-pos.x,old.y-pos.y)>.8)this.lastMove=performance.now();
    if(changed||force){old?.el?.classList.remove('rev14-lit');if(el){el.classList.add('rev14-lit');this.contour=this.makeContour(el,g);this.contourRefresh=performance.now()+350;}else this.contourRefresh=0;}
    if(!old){this.sample(true);this.sceneDirty=false;this.nextSceneCheck=performance.now()+VIDEO_SAMPLE_MS;}
    if(first){this.x=pos.x;this.y=pos.y;this.resizeParticles(this.env.particleCount??160);}
    if(el&&changed){
      this.travelStart=performance.now();this.burstStart=this.travelStart;
      this.focusHopAt=old?.el&&!pointer&&(!this.env.mouseActive?.()||this.env.externalFocus)?this.travelStart:null;
    }else if(pointer)this.focusHopAt=null;
    this.tune(inputNow,!this.tuning||Boolean(wasIdle));
    this.ensureFrame();
  }
  ensureFrame(){if(!this.frameId){this.lastFrame=0;this.nextDraw=0;this.frameId=requestAnimationFrame(ms=>this.frame(ms));}}
  frame(ms){
    this.frameId=0;if(this.env.windowPause?.()){this.suspend();return;}if(!this.allowed()){this.hide(true);return;}
    this.tune(ms);const budget=Math.max(this.tuning?1000/this.tuning.fps:(this.env.frameInterval??0),frameBudget(root().dataset.performance,window.launcherFrameMs));
    if(budget&&this.nextDraw&&ms+.3<this.nextDraw){this.frameId=requestAnimationFrame(next=>this.frame(next));return;}
    this.nextDraw=budget?(this.nextDraw&&ms-this.nextDraw<budget?this.nextDraw+budget:ms+budget):0;
    const drawStart=performance.now(),cfg=this.env.config?.()||{};const dtMs=clamp(this.lastFrame?ms-this.lastFrame:16.67,0,85),t=this.effectClock.visualTime(ms)/1000;this.lastFrame=ms;
    if(this.retargAfterWake){
      this.retargAfterWake=false;this.resize();
      if(this.target?.el){const g=this.geometry();this.contour=this.makeContour(this.target.el,g);Object.assign(this.target,this.center(this.target.el,g));}
      this.sceneDirty=true;
    }
    if(!this.env.staticPalette&&this.target&&(this.sceneDirty||ms>=this.nextSceneCheck)){
      this.sceneDirty=false;this.nextSceneCheck=ms+VIDEO_SAMPLE_MS;this.sample(false,ms);
    }
    if(this.profileFrom)this.updateProfile(ms);
    const visible=!!this.target,locked=!!this.target?.el,duration=trailDuration(this.env.state.settings.focusTrailMs),ctx=this.ctx;
    if(visible){const f=1-Math.exp(-dtMs/115);this.x+=(this.target.x-this.x)*f;this.y+=(this.target.y-this.y)*f;}
    if(visible&&!this.env.staticPalette)this.sampleLocalTone(ms);
    const speed=visible?Math.hypot(this.target.x-this.x,this.target.y-this.y):0;
    this.alpha+=(Number(visible)-this.alpha)*(1-Math.exp(-dtMs/(visible?120:Math.max(100,duration*.45))));
    if(!visible&&this.alpha<.012){this.hide(true);return;}
    if(locked&&this.contourRefresh&&ms>=this.contourRefresh){this.contourRefresh=0;const g=this.geometry();this.contour=this.makeContour(this.target.el,g);Object.assign(this.target,this.center(this.target.el,g));}
    const stationary=ms-this.lastMove>150&&speed<4.5;
    const travel=locked?clamp((ms-(this.travelStart??ms))/420,0,1):1, scatter=Math.sin(Math.PI*travel);
    const capture=locked&&this.contour?.outer&&cfg.iconSnap!==false?contourCapture(speed,travel):0;
    // Keep the approach smooth; get a firm grip near the destination without
    // tightening the fully settled scatter or shifting the travelling tail.
    const shapeBase=locked?Math.max(.12,Math.min(travel*travel*(3-2*travel),1-clamp(speed/95,0,.88))):0;
    // Button/keyboard focus hops directly between two locked targets. Release
    // the previous contour first, like a pointer crossing the open space.
    const hopAge=ms-(this.focusHopAt??-10000);
    const focusHop=locked&&hopAge>=0&&hopAge<430&&speed>3;
    const release=focusHop?clamp((speed-3)/16,0,1)*Math.max(0,1-hopAge/430):0;
    const desiredShape=mix(shapeBase,1,capture*.94)*(1-.85*release),anchor=capture*.78;
    this.orbitMix+=(Number(stationary)-this.orbitMix)*(1-Math.exp(-dtMs/(stationary?Math.max(350,duration*.83):280)));
    this.shapeMix+=(desiredShape-this.shapeMix)*(1-Math.exp(-dtMs/(locked?mix(mix(230,72,capture),47,Math.min(1,release*1.65)):Math.max(220,duration*.54))));
    this.history.unshift({x:this.x,y:this.y,ms});const lagMax=duration*.7;while(this.history.length>1&&(ms-this.history[this.history.length-1].ms>lagMax+40||this.history.length>320))this.history.pop();
    const scratch={};
    let cometMix=0;
    if(visible&&cfg.cometTrail!==false&&this.history.length>1){
      sampleTrailHistory(this.history,ms-80,scratch);
      const travelled=Math.hypot(this.x-scratch.x,this.y-scratch.y);
      const move=clamp((Math.max(travelled,speed*.62)-2.5)/12,0,1);
      const goal=move*move*(3-2*move),last=this.cometMix??0;
      this.cometMix=mix(last,goal,1-Math.exp(-dtMs/(goal>last?36:125)));
      cometMix=this.cometMix>.004?this.cometMix:0;
    }else this.cometMix=0;
    const cometWeight=cometMix*(1-this.shapeMix*(1-.85*release));
    ctx.clearRect(-48,-48,this.width+96,this.height+96);ctx.globalCompositeOperation='lighter';
    const softIcon=this.contour?.soft,iconSpread=num(cfg.iconSpread,5,0,9),iconBrightness=num(cfg.iconBrightness,1.20,.5,1.75);
    const flicker=.91+.055*Math.sin(t*7.1)+.035*Math.sin(t*11.8+2),breath=cfg.breathingEffect!==false&&stationary?1+Math.sin(t*1.55)*num(cfg.breathStrength,.08,0,.25):1,strength=this.alpha*flicker*(this.profile?.opacity??.8)*breath*num(cfg.brightnessGain,1,1,1.75);
    if(cfg.volumetricGlow!==false){const v=num(cfg.volumeStrength,.35,0,1);this.glow(this.x,this.y,47*breath,strength*v*.23*(1-this.shapeMix*.7));if(this.contour&&this.shapeMix>.1){for(let j=0;j<8;j++){const q=this.travellingPoint(this.contour,this.particles[Math.floor(j*this.particles.length/8)],t,softIcon?1:.35,iconSpread,anchor);this.glow(q.x,q.y,(softIcon?14:23)*breath,strength*v*(softIcon?.15*(q.spark??1):.16)*this.shapeMix,j%3===0?this.secondaryGlow:this.glowSprite);}}}
    // No translucent history sprites: only a bright core and live particles.
    this.glow(this.x,this.y,36,strength*.88*(1-this.shapeMix*.95));this.glow(this.x,this.y,15,strength*.98*(1-this.shapeMix));
    if(this.contour&&!softIcon&&this.shapeMix>.02){for(let j=0;j<16;j++){const q=this.travellingPoint(this.contour,this.particles[Math.floor(j*this.particles.length/16)],t,.45,iconSpread,anchor);this.glow(q.x,q.y,this.contour.kind==='text'?9:this.contour.precise?6:12,strength*this.shapeMix*(this.contour.kind==='text'?.15:.28)*(.85+.15*Math.sin(t*6+j*2)));}}
    // Brighten only the small spark sprites; leave the wide halo and path unchanged.
    for(const p of this.particles){const a=p.phase+t*p.rate,rr=p.orbit+Math.sin(t*1.5+p.seed)*3,ox=Math.cos(a)*rr,oy=Math.sin(a)*rr*.8;
      const hist=this.history[historyIndex(this.history,ms-p.lag*lagMax)];let px=hist.x+ox*.65,py=hist.y+oy*.65;
      px+=(this.x+ox-px)*this.orbitMix;py+=(this.y+oy-py)*this.orbitMix;
      let cometAlpha=1,cometSize=1;
      if(cometWeight>.004){
        const tail=cometSpark(this.history,ms,lagMax,p,t,scratch);
        px=mix(px,tail.x,cometMix);py=mix(py,tail.y,cometMix);
        cometAlpha=mix(1,tail.opacity,cometWeight);cometSize=mix(1,tail.size,cometWeight);
      }
      let outerNormal=null,spark=1;
      if(this.contour&&this.shapeMix>.001){
        const q=this.travellingPoint(this.contour,p,t,1,iconSpread,anchor);spark=q.spark===undefined?1:mix(1,Math.min(1.55,iconBrightness*(.10+1.58*q.spark)),this.shapeMix);px+=(q.x-px)*this.shapeMix;py+=(q.y-py)*this.shapeMix;
        if(this.contour.outer&&locked&&travel>.35)outerNormal=q;
      }
      if(!visible){px=p.x+Math.sin(p.seed)*5;py=p.y-4;}
      const burstAge=ms-(this.burstStart??-1000),burst=cfg.particleBurst!==false&&burstAge>=0&&burstAge<600?Math.sin(Math.PI*burstAge/600)*num(cfg.burstStrength,1,0,2)*12:0;
      const cap=this.contour?.precise ? .24 : this.contour?.compact ? .42 : 1;
      const spread=cap*(scatter*(3+6*p.lag)+burst*(.4+.6*p.lag))*(1-.83*cometWeight)*(1-.55*capture);
      if(outerNormal){px+=outerNormal.nx*spread*.65;py+=outerNormal.ny*spread*.65;}
      else{px+=Math.cos(p.phase)*spread;py+=Math.sin(p.phase)*spread;}
      const follow=mix(this.contour?.precise&&locked&&travel>.8 ? 17+18*p.lag : 65+55*p.lag,28+18*p.lag,cometWeight);
      const arrivalGrip=capture*(1-clamp((this.shapeMix-.94)/.06,0,1));
      const f=1-Math.exp(-dtMs/mix(follow,15+14*p.lag,arrivalGrip));p.x+=(px-p.x)*f;p.y+=(py-p.y)*f;
      this.glow(p.x,p.y,p.r*mix(2.2,1.83,softIcon?this.shapeMix:0)*cometSize,strength*spark*cometAlpha*(.42+.53*Math.sin(t*4.1+p.seed)**2),p.u% .3<.1?this.secondaryParticle:this.particleSprite);
    }
    ctx.globalAlpha=1;ctx.globalCompositeOperation='source-over';this.drawCost=this.drawCost*.9+(performance.now()-drawStart)*.1;this.frameId=requestAnimationFrame(next=>this.frame(next));
  }
  hide(immediate=false){
    this.target?.el?.classList.remove('rev14-lit');this.target=null;this.sampleSource=null;this.videoAtlas=null;this.sceneSourceRect=null;this.sceneDirty=false;this.retargAfterWake=false;
    if(this.raf){cancelAnimationFrame(this.raf);this.raf=0;}
    if(immediate){this.mouseInside=false;this.pointer=null;this.layer.classList.remove('visible');if(this.frameId)cancelAnimationFrame(this.frameId);this.frameId=0;this.alpha=0;this.shapeMix=0;this.orbitMix=1;this.cometMix=0;this.focusHopAt=null;this.contour=null;this.particles=[];this.history=[];this.profile=this.profileFrom=this.profileTarget=null;this.ctx?.clearRect(-48,-48,(this.width||0)+96,(this.height||0)+96);}
    else if(this.particles.length)this.ensureFrame();
  }
  destroy(){this.hide(true);this.destroyed=true;this.abort.abort();this.resizeObserver.disconnect();this.sceneObserver?.disconnect();this.unsub.forEach(off=>off());this.unsub=[];this.spriteCache.clear();this.layer.remove();}

}
