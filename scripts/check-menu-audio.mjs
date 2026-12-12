import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {join as pathJoin} from 'node:path';

const sounds=fs.readFileSync('renderer/js/sound.js','utf8');
const tests={played:[],clock:0,fetches:[]};
const gain=()=>({gain:{setTargetAtTime(){},setValueAtTime(){}},connect(){return this;}});
class AudioMock{
 constructor(){this.sampleRate=48000;this.state='running';this.currentTime=0;this.destination={};}
 createGain(){return gain();}
 createBuffer(){return {copyToChannel(){}};}
 createConvolver(){return gain();}
 decodeAudioData(data){return Promise.resolve({duration:data.duration});}
 createBufferSource(){return {connect(){return this;},start(){tests.played.push([this.buffer.duration,Boolean(this.loop)]);},stop(){}};}
}
function harness(packPresent) {
const audioCtx=vm.createContext({URL,navigator:{},window:{},AudioContext:AudioMock,performance:{now:()=>tests.clock},setTimeout(){},clearTimeout(){},clearInterval(){},configureHaptics(){},feel(){},probe(){},
 fetch:async url=>{const path=String(url);tests.fetches.push(path);if(path.endsWith('/generated/pack.json'))return {ok:packPresent,json:async()=>({version:1})}; if(path.endsWith('pack.json'))return {ok:false};
 const filename=path.split('/').at(-1);if (process.argv[2]) assert(fs.statSync(pathJoin(process.argv[2],filename)).size > 0);
 return {ok:true,arrayBuffer:async()=>({duration:filename.startsWith('music_')?30:.1})};}});
vm.runInContext(sounds.replace(/^import .*?;\s*$/gm,'').replace(/^export /gm,'').replace('import.meta.url',"'https://test/renderer/js/sound.js'")+'\nObject.assign(this,{EXTRA_NAV,configureSound,withBuiltinPacks,previewExtraNav,setAmbient,setSoundPacks,sfx});',audioCtx);
return audioCtx;
}
assert.equal((await harness(false).withBuiltinPacks([{id:'existing-pack'}])).length, 1);
const {EXTRA_NAV,configureSound,withBuiltinPacks,previewExtraNav,setAmbient,setSoundPacks,sfx}=harness(true);
const packs=await withBuiltinPacks([{id:'existing-pack'}]);
assert.equal(packs.length,7);assert.equal(packs[0].id,'existing-pack');
for(const [id] of EXTRA_NAV.filter(([id])=>!['windows','muted'].includes(id))){
 configureSound({uiSounds:true,uiVolume:60,navigationTone:id,vibration:false});
 const before=tests.played.length;await previewExtraNav(id);assert.equal(tests.played.length,before+1);
}
assert(tests.fetches.some(url=>url.endsWith('/sounds/generated/classic_select.ogg')));
let before=tests.played.length;sfx.move();sfx.move();assert.equal(tests.played.length,before+1);
tests.clock+=75;sfx.move();assert.equal(tests.played.length,before+2);
configureSound({uiSounds:false,uiVolume:60,navigationTone:'classic'});before=tests.played.length;await previewExtraNav('classic');sfx.move();assert.equal(tests.played.length,before);
for(const pack of packs.slice(1)){setAmbient(false);const loaded=await setSoundPacks(packs,null,pack.id);assert(loaded.music);setAmbient(true,.25);assert.deepEqual(tests.played.at(-1),[30,true]);}
setAmbient(false);
console.log('Optional audio: default without a pack; 10 cues, 6 looping tracks, mute and throttling with a pack.');
