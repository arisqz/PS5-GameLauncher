import {state,api,emit} from './state.js';
import {safeTheme,applyCustomTheme,THEME_DEFAULT} from './rev8theme.js';
import {trailerHold,trailerChanged} from './trailers.js';
import {confirmDialog,infoDialog,optionsMenu} from './ui/dialogs.js';
import {mountOverlay,FocusList} from './ui/overlay.js';
import {h,escapeHtml,fmtBytes} from './util.js';
import {t} from './i18n.js';
import {renderHints} from './ui/glyphs.js';
const palettes=['#ffffff','#83b9ff','#b9d9ff','#9d83ff','#ff87bf','#ffb26b','#72e8c5','#f1d77b','#171e2b','#222222','#142b2c','#2e1b38','#35231a','#0d121d'];
export function openThemeEditor(){
 return new Promise(resolve=>{
  let draft=safeTheme(state.settings.customTheme),saving=false,closed=false;
  const overlay=h('div',{class:'overlay dialog-overlay rev8-theme-overlay'}),panel=h('div',{class:'dialog rev8-theme-panel'}),preview=h('div',{class:'rev8-preview'}),rows=h('div',{class:'rev8-theme-rows'}),hints=h('div',{class:'dlg-hints'});
  panel.append(h('div',{class:'dlg-title',text:t('Live Theme Editor')}),preview,rows,hints);overlay.append(panel);
  const sample=h('div',{class:'rev8-preview-card'},h('div',{class:'rev8-preview-title',text:t('Theme Preview')}),h('div',{class:'rev8-preview-text',text:t('Game Library')}),h('div',{class:'switch on'},h('i',{})),h('div',{class:'rev8-preview-progress'},h('i',{})));preview.append(sample);
  const specs=[['enabled','Custom Theme'],['accent','Accent Color'],['menu','Menu Color'],['focus','Focus Color'],['glow','Glow Intensity'],['spark','Spark Intensity'],['glass','Glass Intensity']];
  const values=[];const els=[];let nav,ctl;
  function update(){applyCustomTheme(draft);preview.style.setProperty('--preview-accent',draft.accent);preview.style.setProperty('--preview-menu',draft.menu);preview.style.setProperty('--preview-focus',draft.focus);for(const k of ['glow','spark','glass'])preview.style.setProperty(`--preview-${k}`,draft[k]/100);specs.forEach(([k],i)=>{values[i].textContent=k==='enabled'?t(draft.enabled?'On':'Off'):typeof draft[k]==='number'?`${draft[k]}%`:draft[k];if(typeof draft[k]==='string')values[i].style.setProperty('--swatch',draft[k]);});}
  function step(i,dir){if(saving||i<0||i>=specs.length)return;const k=specs[i][0];if(k==='enabled')draft.enabled=!draft.enabled;else if(typeof draft[k]==='number')draft[k]=Math.max(0,Math.min(100,draft[k]+dir*5));else {const colors=k==='menu'?palettes.slice(8):palettes.slice(0,8);const p=colors.indexOf(draft[k]);draft[k]=colors[(p+dir+colors.length)%colors.length];}update();}
  specs.forEach(([k,label],i)=>{const value=h('span',{class:`rev8-value${typeof draft[k]==='string'?' color':''}`});values.push(value);const row=h('div',{class:'rev8-theme-row set-item'},h('span',{text:t(label)}),h('button',{class:'rev8-step',text:'‹',onclick:e=>{e.stopPropagation();nav.set(i);step(i,-1);}}),value,h('button',{class:'rev8-step',text:'›',onclick:e=>{e.stopPropagation();nav.set(i);step(i,1);}}));row.addEventListener('click',()=>{nav.set(i);step(i,1);});rows.append(row);els.push(row);});
  const actions=h('div',{class:'rev8-theme-actions'});for(const [label,fn] of [['Reset Theme',()=>{draft={...THEME_DEFAULT,enabled:true};update();}],['Save Theme',save],['Cancel',cancel]]){const b=h('button',{class:'dlg-btn',text:t(label),onclick:()=>{nav.set(els.indexOf(b));fn();}});actions.append(b);els.push(b);}panel.insertBefore(actions,hints);
  nav=new FocusList(els);renderHints(hints,[['adjust','Adjust'],['confirm','OK'],['back','Cancel']]);
  async function save(){if(saving)return;saving=true;try{state.settings=await api.setSettings({customTheme:safeTheme(draft)});emit('settings','customTheme');ctl.close(true);}catch(e){saving=false;await infoDialog({title:'Live Theme Editor',html:escapeHtml(String(e?.message||e))});}}
  function cancel(){if(!saving)ctl.close(false);}
  ctl=mountOverlay(overlay,action=>{if(action==='up')nav.move(-1);else if(action==='down')nav.move(1);else if(action==='left'||action==='right')step(nav.index,action==='left'?-1:1);else if(action==='confirm'){if(nav.index<specs.length)step(nav.index,1);else nav.current?.click();}else if(action==='back')cancel();return true;},{dimApp:false,onClose:result=>{if(closed)return;closed=true;applyCustomTheme(state.settings.customTheme);resolve(!!result);}});
  update();
 });
}
let cacheOpen=false;
export async function openTrailerCache(){
 if(cacheOpen)return;cacheOpen=true;trailerHold(true);
 try{
  // Release any playback/file handle before asking the backend to delete.
  let data=await api.trailerCacheList(),page=0;
  while(true){
   const entries=Array.isArray(data?.files)?data.files:[];
   const pages=Math.max(1,Math.ceil(entries.length/10));page=Math.min(page,pages-1);
   const picked=await optionsMenu({title:'Trailer Cache Manager',look:'profile',wide:true,items:[{label:`${t('Cache Usage')}: ${fmtBytes(data.total||0)} · ${entries.length}`,disabled:true},{label:t('Old trailer versions are automatically removed. Current trailers and original video files are kept.'),disabled:true},{label:'Clear Trailer Cache',value:'all',disabled:!entries.length},...entries.slice(page*10,page*10+10).map(f=>({label:`${f.name||t('Older Cached Trailer')} · ${fmtBytes(f.bytes)}`,value:f.key})),...(pages>1?[{label:`${t('Previous Page')} (${page+1}/${pages})`,value:'prev',disabled:page===0},{label:'Next Page',value:'next',disabled:page>=pages-1}]:[]),{label:'Close',value:'close'}]});
   if(!picked||picked.value==='close')break;
   if(picked.value==='next'){page++;continue;}if(picked.value==='prev'){page--;continue;}
   const all=picked.value==='all';if(!await confirmDialog({title:all?'Clear Trailer Cache':'Remove Cached Trailer',message:'Only cached copies are removed. Original videos and game settings are kept. The trailer can be downloaded again.',confirmLabel:'Delete',danger:true}))continue;
   try{const result=await api.trailerCacheDelete(all?null:picked.value);await infoDialog({title:'Trailer Cache Manager',html:escapeHtml(`${t('Freed Space')}: ${fmtBytes(result.bytes||0)} · ${result.removed||0} ${t('Files Removed')}${result.skipped?` · ${result.skipped} ${t('Files Skipped')}`:''}`)});}catch(e){await infoDialog({title:'Trailer Cache Manager',html:escapeHtml(t(String(e?.message||e)))});}
   data=await api.trailerCacheList();
  }
 }catch(e){await infoDialog({title:'Trailer Cache Manager',html:escapeHtml(t(String(e?.message||e)))});}finally{cacheOpen=false;trailerHold(false);trailerChanged();}
}
