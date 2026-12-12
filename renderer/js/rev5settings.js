import {safeTheme} from './rev8theme.js';
import { state, api, setSetting, emit, pushNotification } from './state.js';
import { browseFiles } from './ui/filebrowser.js';
import { confirmDialog, infoDialog, optionsMenu } from './ui/dialogs.js';
import { escapeHtml } from './util.js';
import { t } from './i18n.js';
// Export preferences only: no account tokens, paths to executables, or personal profiles.
const BOOL=['maxPerformance','smoothTransitions','focusTravel','adaptiveLightTone','shaderPrewarming','fastQuickMenu','motionPolish','heroMotion','showClock','clock24','uiSounds','ambient','fullscreen','reduceMotion','vibration','pauseGames','warmOverlay','coldBootEveryStart','trailerEnabled','trailerInstantPreview','trailerPrefetch','trailerAuto','trailerSkipBlack','trailerHardwareAcceleration','gameResourceSaving','interfaceEffects','glowEffects','sparkEffects','liquidGlass','dynamicLighting','cinematicLaunch','audioCrossfade','seamlessSwitch'];
const RANGES={focusTrailMs:[150,1800],uiVolume:[0,100],ambientVolume:[0,100],themeMusicVolume:[0,100],trailerVolume:[0,100],trailerDelay:[0,10000],glowIntensity:[0,100],sparkIntensity:[0,100],glassIntensity:[0,100],lightingIntensity:[0,100],crossfadeMs:[0,2000],uiScale:[80,125],homeCount:[6,30]};
const CHOICES={performanceMode:['performance','balanced','quality'],background:['animated','static','off'],homeSort:['recent','name','added','playtime'],trailerQuality:['360','480','720','1080','1440','2160','best'],launcherResolution:['auto','360','480','720','900','1080','1440','2160','2880','4320'],onLaunch:['minimize','stay'],font:['system','sst']};
export function safeSettings(input){
 const out={};if(!input || typeof input!=='object')return out;
 for(const k of BOOL)if(typeof input[k]==='boolean')out[k]=input[k];
 for(const [k,[min,max]] of Object.entries(RANGES))if(typeof input[k]==='number' && Number.isFinite(input[k]))out[k]=Math.round(Math.max(min,Math.min(max,input[k])));
 for(const k of ["glowIntensity","sparkIntensity","glassIntensity","lightingIntensity"])if(input[k]==="auto")out[k]="auto";
 for(const [k,choices] of Object.entries(CHOICES))if(choices.includes(input[k]))out[k]=input[k];
 if(typeof input.launcherHz==='string' && (/^(auto|infinite)$/.test(input.launcherHz)||(/^\d+$/.test(input.launcherHz)&&+input.launcherHz>=1&&+input.launcherHz<=1000)))out.launcherHz=input.launcherHz;
 if(input.customTheme && typeof input.customTheme==='object')out.customTheme=safeTheme(input.customTheme);
 return out;
}
export function safeProfile(input){
 const p={}; if(!input||typeof input!=='object')return p;
 if(CHOICES.trailerQuality.includes(input.trailerQuality))p.trailerQuality=input.trailerQuality;
 if(typeof input.trailerVolume==='number'&&Number.isFinite(input.trailerVolume))p.trailerVolume=Math.max(0,Math.min(100,Math.round(input.trailerVolume)));
 for(const k of ['performanceMode','launcherResolution'])if(CHOICES[k].includes(input[k]))p[k]=input[k];
 if(typeof input.launcherHz==='string' && /^(auto|infinite|[1-9]\d{0,2}|1000)$/.test(input.launcherHz))p.launcherHz=input.launcherHz;
 if(['default','borderless','fullscreen'].includes(input.gameDisplayMode))p.gameDisplayMode=input.gameDisplayMode;
 if(typeof input.cinematicLaunch==='boolean')p.cinematicLaunch=input.cinematicLaunch;
 return p;
}
async function result(title,fn){try{return await fn();}catch(e){await infoDialog({title,html:escapeHtml(String(e?.message||e))});}}
export async function pickWallpaper(){return result('Animated Wallpaper',async()=>{const file=await browseFiles({title:'Choose Wallpaper Video',exts:['mp4','webm'],key:'rev5-wallpaper'});if(!file)return;const name=await api.rev5Wallpaper(file);await setSetting('wallpaperFile',name);await setSetting('wallpaperEnabled',true);});}
export async function exportBackup(){return result('Settings Backup',async()=>{const dir=await browseFiles({title:'Choose Backup Folder',mode:'folder',key:'rev5-backup'});if(!dir)return;const profiles=state.games.filter(g=>g.customProfile).map(g=>({id:g.id,profile:safeProfile(g.customProfile)}));const name=await api.rev5BackupWrite(dir,JSON.stringify({format:'PS5GL-settings-v1',settings:safeSettings(state.settings),profiles},null,2));await infoDialog({title:'Backup Saved',html:escapeHtml(name)});});}
export async function importBackup(){return result('Settings Backup',async()=>{const path=await browseFiles({title:'Choose Settings Backup',exts:['json'],key:'rev5-backup'});if(!path)return;const data=JSON.parse(await api.rev5BackupRead(path));if(data?.format!=='PS5GL-settings-v1')throw new Error(t('Invalid Settings Backup'));const patch=safeSettings(data.settings);if(!await confirmDialog({title:'Restore Settings?',message:'Restore visual and performance preferences and matching game profiles. Accounts and game saves are unchanged.',confirmLabel:'Restore'}))return;state.settings=await api.setSettings(patch);emit('settings',null);for(const item of (Array.isArray(data.profiles)?data.profiles:[]).slice(0,1000)){if(state.games.some(g=>g.id===item?.id))await api.updateGame(item.id,{customProfile:safeProfile(item.profile)});}const latest=await api.getState();state.games=latest.games;emit('games');await infoDialog({title:'Settings Restored',html:escapeHtml(t('Backup restored successfully.'))});});}
export async function editGameProfile(game,anchor){
 let profile=safeProfile(state.games.find(g=>g.id===game.id)?.customProfile);
 const options={
   gameDisplayMode:['Game Display Mode',[{value:'default',label:'Game Default'},{value:'borderless',label:'Borderless Window (request)'},{value:'fullscreen',label:'Fullscreen (request)'}]],
   trailerQuality:['Trailer Quality',CHOICES.trailerQuality.map(v=>({value:v,label:v==='best'?'Best Available':`${v}p`}))],
   trailerVolume:['Trailer Volume',[0,10,25,50,75,100].map(v=>({value:v,label:`${v}%`}))],
   cinematicLaunch:['Cinematic Game Launch',[{value:true,label:'On'},{value:false,label:'Off'}]],
   performanceMode:['Performance Mode',['performance','balanced','quality'].map(v=>({value:v,label:v[0].toUpperCase()+v.slice(1)}))],
   launcherResolution:['Launcher Render Resolution',CHOICES.launcherResolution.filter(v=>v==='auto'||Number(v)<=screen.height*(devicePixelRatio||1)).map(v=>({value:v,label:v==='auto'?'Automatic':`${v}p`}))],
   launcherHz:['Launcher Animation Rate',['auto','30','60','90','120','144','165','200','240','infinite'].map(v=>({value:v,label:v==='auto'?'Automatic':v==='infinite'?'Unlimited':`${v} Hz`}))]
 };
 const save=async()=>{await api.updateGame(game.id,{customProfile:profile});const local=state.games.find(g=>g.id===game.id);if(local)local.customProfile={...profile};emit('games');};
 const change=async(k)=>{const [title,items]=options[k];const c=await optionsMenu({title,anchor,items:[{value:null,label:k==='gameDisplayMode'?'Launcher Default (Borderless Window)':'Use Global Setting',checked:profile[k]===undefined},...items.map(i=>({...i,checked:i.value===profile[k]}))]});if(!c)return;if(c.value===null)delete profile[k];else profile[k]=c.value;await save();};
 await optionsMenu({title:'Game Profile',anchor,items:[...Object.keys(options).map(k=>({label:options[k][0],submenu:true,run:()=>change(k)})),{label:'Reset Game Profile',run:async()=>{profile={};await save();}}]});
}
