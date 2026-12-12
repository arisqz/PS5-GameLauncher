// Validated custom appearance tokens; no arbitrary CSS is accepted.
export const THEME_DEFAULT={enabled:false,accent:'#83b9ff',menu:'#171e2b',focus:'#b9d9ff',glow:65,spark:55,glass:70};
export function safeTheme(v){
 const out={...THEME_DEFAULT};if(!v||typeof v!=='object')return out;
 out.enabled=v.enabled===true;
 for(const k of ['accent','menu','focus'])if(typeof v[k]==='string'&&/^#[0-9a-f]{6}$/i.test(v[k]))out[k]=v[k];
 for(const k of ['glow','spark','glass'])if(typeof v[k]==='number'&&Number.isFinite(v[k]))out[k]=Math.round(Math.max(0,Math.min(100,v[k])));
 return out;
}
const rgb=hex=>[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16));
const shade=(hex,f)=>rgb(hex).map(n=>Math.round(n*f)).join(' ');
export function applyCustomTheme(value,root=document.documentElement){
 const s=safeTheme(value),style=root.style;
 const tokens=['--accent','--fill','--focus-theme','--menu','--menu-a','--menu-b','--menu-c','--widget','--rev8-glow','--rev8-spark','--rev8-glass'];
 if(!s.enabled){delete root.dataset.rev8Theme;for(const k of tokens)style.removeProperty(k);return;}
 root.dataset.rev8Theme='on';
 style.setProperty('--accent',rgb(s.accent).join(' '));
 style.setProperty('--fill',rgb(s.accent).join(' '));
 style.setProperty('--focus-theme',rgb(s.focus).join(', '));
 style.setProperty('--menu',s.menu);style.setProperty('--menu-a',`rgb(${shade(s.menu,1.18)})`);style.setProperty('--menu-b',s.menu);style.setProperty('--menu-c',`rgb(${shade(s.menu,.72)})`);style.setProperty('--widget',s.menu);
 for(const k of ['glow','spark','glass'])style.setProperty(`--rev8-${k}`,String(s[k]/100));
}
