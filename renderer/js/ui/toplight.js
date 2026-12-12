// Rev12: one persistent compositor light. The same glow travels between targets
// rather than spawning an independent flash at every navigation step.
const clamp=(n,a,b)=>Math.min(b,Math.max(a,n));
export function trailDuration(value){const n=Number(value);return Number.isFinite(n)&&value!=null?clamp(Math.round(n),200,1400):600;}
export function adaptiveLight(rgb,accent,auto=true,mode='balanced'){
  const clean=(v,f)=>Array.isArray(v)&&v.length===3&&v.every(Number.isFinite)?v.map(n=>clamp(n,0,255)):f;
  rgb=clean(rgb,[40,49,70]);accent=clean(accent,[182,214,255]);
  const lum=(.2126*rgb[0]+.7152*rgb[1]+.0722*rgb[2])/255;
  const contrast=Math.max(...rgb)-Math.min(...rgb);
  // Bright backgrounds need more energy and a visible darker rim; dark scenes
  // get a softer highlight. Shake remains deliberately small in CSS pixels.
  const budget=mode==='performance'?.60:mode==='quality'?1:.85;
  const strength=clamp((.56+.42*lum)*budget,.25,1);
  const shake=clamp((.85+2.0*lum)*budget,.45,3);
  let color=accent;
  if(auto){
    const mix=contrast<16?.18:.8;
    // Lift dark hues toward white without losing the artwork's dominant hue.
    const max=Math.max(1,...rgb);
    const vivid=rgb.map(n=>Math.round(88+167*n/max));
    color=vivid.map((n,i)=>Math.round(n*mix+accent[i]*(1-mix)));
  }
  return {color,strength,shake,rim:clamp(.10+.48*lum,.10,.58)};
}
export function averagePixels(data){
  let r=0,g=0,b=0,n=0;
  for(let i=0;i+3<data.length;i+=4){if(data[i+3]<32)continue;r+=data[i];g+=data[i+1];b+=data[i+2];n++;}
  return n?[r/n,g/n,b/n].map(Math.round):null;
}
const rgbOf=(s)=>{const n=String(s||'').match(/\d+(?:\.\d+)?/g)?.map(Number);return n?.length===3?n:null;};
export class TopLight {
  constructor(bar,items,settings,visible){
    this.bar=bar;this.items=items;this.settings=settings;this.visible=visible;
    this.inside=false;this.target=null;this.shown=false;this.frame=0;this.timer=0;this.dockTimer=0;this.epoch=0;this.video=null;this.videoColor=null;
    this.motion=matchMedia('(prefers-reduced-motion: reduce)');
    this.el=document.createElement('i');this.el.className='rev12-toplight';this.el.setAttribute('aria-hidden','true');
    this.el.innerHTML='<i class="rev12-halo"></i><i class="rev12-core"></i>';bar.append(this.el);
    const move=e=>{if(e.pointerType!=='mouse')return;this.pointer(e);};
    bar.addEventListener('pointerenter',move);bar.addEventListener('pointermove',move,{passive:true});
    bar.addEventListener('pointerleave',()=>this.leave());
    window.addEventListener('blur',()=>this.reset());
    document.addEventListener('visibilitychange',()=>{if(document.hidden)this.reset();});
    this.motion.addEventListener?.('change',()=>{if(this.motion.matches)this.reset();});
    window.addEventListener('resize',()=>{this.pointerRect=this.bar.getBoundingClientRect();if(this.shown&&this.target)this.position(this.target);});
  }
  enabled(){const s=this.settings();return this.visible()&&!document.hidden&&!this.motion.matches&&!s.maxPerformance&&s.focusTravel!==false&&s.glowEffects!==false&&s.interfaceEffects!==false&&!s.reduceMotion&&!document.body.classList.contains('reduce-motion');}
  pointer(e){
    if(!this.enabled())return this.reset();
    if(!this.inside)this.pointerRect=this.bar.getBoundingClientRect();
    this.inside=true;this.point={x:e.clientX,y:e.clientY};
    this.hit=this.items.find(el=>el===e.target||el.contains(e.target))||null;
    // Coalesce fast mice: one transform update per displayed frame at most.
    if(!this.frame)this.frame=requestAnimationFrame(()=>{this.frame=0;if(!this.inside||!this.enabled())return;if(this.hit&&this.hit===this.target&&this.shown)return;this.position(this.hit,this.point);});
  }
  focus(el){if(this.inside)return;if(!el||!this.enabled())return this.reset();if(el!==this.target||!this.shown)this.position(el);}
  position(el,point){
    if(!this.enabled())return this.reset();
    const old=this.target;const rect=point&&!el&&this.pointerRect?this.pointerRect:this.bar.getBoundingClientRect();const box=el?.getBoundingClientRect();
    if(!rect.width||!rect.height||(!box&&!point))return this.reset();
    const x=(box?box.left+box.width/2:point.x)-rect.left;
    const y=(box?box.top+box.height/2:point.y)-rect.top;
    const first=!this.shown;
    const changed=el!==old;
    this.target=el;this.shown=true;
    const ms=trailDuration(this.settings().focusTrailMs);
    this.el.style.setProperty('--light-ms',`${ms}ms`);
    this.el.style.setProperty('--light-move',`${first?0:el||old?ms:Math.min(145,ms/3)}ms`);
    this.el.style.setProperty('--light-x',`${x}px`);this.el.style.setProperty('--light-y',`${y}px`);
    this.el.style.setProperty('--light-sx',String(box?clamp((box.width+44)/100,.72,3.8):.76));
    this.el.style.setProperty('--light-sy',String(box?clamp((box.height+28)/100,.65,1.9):.76));
    if(first||changed){this.updateColor();this.schedule();}
    this.el.classList.add('visible');
    if(first||changed){
      clearTimeout(this.dockTimer);this.shakeAnim?.cancel();
      this.el.classList.remove('docked');
      if(el){
        const dock=()=>{if(!this.shown||this.target!==el||!this.enabled())return;this.el.classList.add('docked');const k=this.palette?.shake||1;
          this.shakeAnim=el.animate?.([{translate:'0 0'},{translate:`${-k}px 0`,offset:.28},{translate:`${k*.65}px 0`,offset:.55},{translate:'0 0'}],{duration:Math.min(360,ms),easing:'ease-out'});};
        if(first)dock();else this.dockTimer=setTimeout(dock,Math.round(ms*.72));
      }
    }
  }
  activeVideo(){return document.querySelector('.custom-trailer.show:not(.rev9-outgoing), .hero-layer.show video.hero-img, .rev5-wallpaper.show');}
  updateColor(){
    const css=getComputedStyle(this.bar);const app=document.getElementById('app');const hero=document.getElementById('hero-bg');
    const art=hero?.classList.contains('has-image')?rgbOf(app?.style.getPropertyValue('--rev12-art-rgb')):null;
    const tint=hero?.classList.contains('has-image')?rgbOf(app?.style.getPropertyValue('--tint')):null;
    const fallback=art||(tint?tint.map(n=>Math.min(255,n/.38)):null)||[40,49,70];
    const video=this.activeVideo();const rgb=video&&video===this.video&&this.videoColor?this.videoColor:fallback;
    const s=this.settings();const p=adaptiveLight(rgb,rgbOf(css.getPropertyValue('--accent')),s.focusAutoTone!==false,s.performanceMode);
    this.palette=p;this.el.style.setProperty('--light-strength',String(p.strength));this.el.style.setProperty('--light-rim',String(p.rim));
    this.el.style.color=`rgb(${p.color.join(' ')})`;
  }
  schedule(){if(this.timer||!this.shown)return;this.timer=setTimeout(()=>{this.timer=0;this.sample();},1100);}
  async sample(){
    if(!this.shown||!this.enabled())return this.reset();
    const video=this.activeVideo();if(video!==this.video){this.video=video;this.videoColor=null;this.failedVideo=null;}
    if(video&&video.readyState>=2&&!video.paused&&!video.seeking&&this.failedVideo!==video&&this.settings().performanceMode!=='performance'){
      const epoch=this.epoch;let bitmap;
      try{
        // Tiny sample of the upper portion of the visible video, not a screen capture.
        bitmap=await createImageBitmap(video,0,0,video.videoWidth,Math.max(1,Math.floor(video.videoHeight*.34)),{resizeWidth:16,resizeHeight:5,resizeQuality:'low'});
        if(epoch!==this.epoch||!this.shown)return;
        if(video!==this.activeVideo()){this.schedule();return;}
        this.canvas ||= document.createElement('canvas');this.canvas.width=16;this.canvas.height=5;
        const ctx=this.canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(bitmap,0,0,16,5);
        const col=averagePixels(ctx.getImageData(0,0,16,5).data);
        if(col)this.videoColor=this.videoColor?col.map((n,i)=>Math.round(.6*this.videoColor[i]+.4*n)):col;
      }catch{if(epoch===this.epoch){this.failedVideo=video;this.videoColor=null;}}finally{bitmap?.close();}
    }
    if(!this.shown||!this.enabled())return this.reset();this.updateColor();this.schedule();
  }
  leave(){this.inside=false;this.hit=null;this.point=null;this.reset();}
  reset(){
    this.epoch++;this.inside=false;this.hit=null;this.point=null;this.target=null;this.shown=false;
    if(this.frame)cancelAnimationFrame(this.frame);this.frame=0;clearTimeout(this.timer);this.timer=0;clearTimeout(this.dockTimer);this.dockTimer=0;
    this.shakeAnim?.cancel();this.el.classList.remove('visible','docked');this.video=null;this.videoColor=null;
  }
  refresh(){if(!this.enabled())this.reset();else if(this.shown){this.el.style.setProperty('--light-ms',`${trailDuration(this.settings().focusTrailMs)}ms`);this.updateColor();}}
}
