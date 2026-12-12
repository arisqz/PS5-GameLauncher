import {h} from '../util.js';
import {t} from '../i18n.js';
import {mountOverlay,FocusList} from './overlay.js';
import {renderHints} from './glyphs.js';
import {trailerHold} from '../trailers.js';
export function trimTrailer(game,info){
 return new Promise(resolve=>{
  const duration=Math.max(.5,Math.min(300,Number(info?.duration)||300));
  let start=Math.min(duration-.25,Math.max(0,Number(game.trailerTrim?.start??info?.autoStart)||0)),end=Math.min(duration,Math.max(start+.25,Number(game.trailerTrim?.end??duration)||duration));
  const effects=['none','fade','zoom'];let intro=game.trailerTrim?.intro||'fade',outro=game.trailerTrim?.outro||'none';
  const overlay=h('div',{class:'overlay dialog-overlay'}),panel=h('div',{class:'dialog rev9-trim-dialog'}),hints=h('div',{class:'dlg-hints'}),els=[];let ctl,nav,video;
  panel.append(h('div',{class:'dlg-title',text:t('Trim Trailer…')}));overlay.append(panel);
  trailerHold(true);
  if(info?.url){video=h('video',{class:'rev9-trim-video',preload:'metadata',muted:true,playsInline:true});video.muted=true;video.src=window.appUrl(info.url);panel.append(video);}
  else panel.append(h('p',{text:t('Play the trailer once to enable its preview.')}));
  const fmt=n=>`${String(Math.floor(n/60)).padStart(2,'0')}:${(n%60).toFixed(1).padStart(4,'0')}`;
  const timeline=h('div',{class:'rev9-timeline'},h('i',{}));panel.append(timeline);
  const vals=[],inputs=[];
  for(const [i,label] of ['Trim Start','Trim End'].entries()){
    const value=h('span',{}),input=h('input',{type:'range',min:0,max:duration,step:.1});const row=h('div',{class:'rev9-trim-row'},h('span',{text:t(label)}),input,value);
    input.addEventListener('input',()=>{nav.set(i);change(i,Number(input.value));});row.addEventListener('click',()=>nav.set(i));panel.append(row);els.push(row);vals.push(value);inputs.push(input);
  }
  for(const [i,label] of ['Trailer Intro Animation','Trailer Outro Animation'].entries()){
    const value=h('button',{class:'dlg-btn'}),row=h('div',{class:'rev9-trim-row'},h('span',{text:t(label)}),value,h('span',{}));value.addEventListener('click',()=>{nav.set(i+2);step(i+2,1)});panel.append(row);els.push(row);vals.push(value);
  }
  const actions=h('div',{class:'rev9-trim-actions'});
  for(const [label,fn] of [['Preview Trim',()=>{if(video){video.currentTime=start;video.play().catch(()=>{});}}],['Save',()=>ctl.close({start,end, intro,outro})],['Cancel',()=>ctl.close(null)]]){const b=h('button',{class:'dlg-btn',text:t(label),onclick:fn});actions.append(b);els.push(b);}panel.append(actions,hints);
  function paint(){inputs[0].value=start;inputs[1].value=end;vals[0].textContent=fmt(start);vals[1].textContent=fmt(end);vals[2].textContent=t(({none:'None',fade:'Fade',zoom:'Zoom'})[intro]);vals[3].textContent=t(({none:'None',fade:'Fade',zoom:'Zoom'})[outro]);timeline.firstElementChild.style.left=`${start/duration*100}%`;timeline.firstElementChild.style.width=`${(end-start)/duration*100}%`;}
  function change(i,v){if(i===0)start=Math.min(end-.25,Math.max(0,v));else end=Math.max(start+.25,Math.min(duration,v));if(video&&video.readyState){video.pause();video.currentTime=i===0?start:Math.max(start,end-.25);}paint();}
  function step(i,d){if(i===0)change(i,start+d*.5);else if(i===1)change(i,end+d*.5);else if(i===2){intro=effects[(effects.indexOf(intro)+d+3)%3];paint();}else if(i===3){outro=effects[(effects.indexOf(outro)+d+3)%3];paint();}}
  if(video)video.addEventListener('timeupdate',()=>{if(video.currentTime>=end){video.pause();video.currentTime=start;}});
  nav=new FocusList(els);renderHints(hints,[['adjust','Adjust'],['confirm','OK'],['back','Cancel']]);paint();
  ctl=mountOverlay(overlay,action=>{if(action==='up')nav.move(-1);else if(action==='down')nav.move(1);else if(action==='left'||action==='right'){if(nav.index<4)step(nav.index,action==='left'?-1:1);else nav.move(action==='left'?-1:1);}else if(action==='confirm'){if(nav.index<4)step(nav.index,1);else nav.current?.click();}else if(action==='back')ctl.close(null);return true;},{onClose:result=>{if(video){video.pause();video.removeAttribute('src');video.load();}trailerHold(false);resolve(result||null);}});
 });
}
