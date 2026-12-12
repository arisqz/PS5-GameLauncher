// Interface language. Strings are written in English in the code and looked
// up here by their English text; anything without a translation stays in
// English. {name}-style placeholders are filled from `vars`.

// Load only the selected dictionary, so added locales do not delay boot.
const LOCALE_LOADERS = Object.freeze({
  de: () => import('./locales/de.js'),
  es: () => import('./locales/es.js'),
  fr: () => import('./locales/fr.js'),
  pt: () => import('./locales/pt.js'),
  tr: () => import('./locales/tr.js'),
  ar: () => import('./locales/ar.js'),
  hi: () => import('./locales/hi.js'),
  zh: () => import('./locales/zh.js'),
  ja: () => import('./locales/ja.js'),
  ko: () => import('./locales/ko.js'),
  ru: () => import('./locales/ru.js'),
  it: () => import('./locales/it.js'),
  id: () => import('./locales/id.js'),
  pl: () => import('./locales/pl.js'),
});

export const LANGUAGES = [
  { value: 'auto', label: 'System Language' },
  { value: 'en', label: 'English' },
  { value: 'de', label: 'Deutsch' },
  { value: 'es', label: 'Español' },
  { value: 'pt', label: 'Português' },
  { value: 'fr', label: 'Français' },
  { value: 'tr', label: 'Türkçe' },
  { value: 'ar', label: 'العربية' },
  { value: 'hi', label: 'हिन्दी' },
  { value: 'zh', label: '简体中文' },
  { value: 'ja', label: '日本語' },
  { value: 'ko', label: '한국어' },
  { value: 'ru', label: 'Русский' },
  { value: 'it', label: 'Italiano' },
  { value: 'id', label: 'Bahasa Indonesia' },
  { value: 'pl', label: 'Polski' },
];

let table = null;
let lang = 'en';

/** Pick the language from the setting ('auto' follows Windows). */
export async function setLanguage(value) {
  const raw = String(value && value !== 'auto' ? value : navigator.language || 'en');
  let code = raw.toLowerCase().split(/[-_]/)[0];
  if (!Object.hasOwn(LOCALE_LOADERS, code)) code = 'en';
  let loaded=null;
  if(code!=='en')try{loaded=(await LOCALE_LOADERS[code]()).default;}catch(err){console.warn('Cannot load locale:',code,err);code='en';}
  lang = code;
  table = loaded;
  document.documentElement.lang = code === 'zh' ? 'zh-Hans' : code;
}

export function language() {
  return lang;
}

export function t(text, vars) {
  if (text == null || text === '') return text;
  let out = String(text);
  if (table) {
    const hit = Object.hasOwn(table,out)?table[out]:null;
    if (hit) out = hit;
  }
  // "context|Text": the same English in another sense, translated apart
  // ("price|Free" is a price, "Free" is free space); English shows just the text.
  if (out === text && /^[a-z]+\|./.test(out)) out = out.slice(out.indexOf('|') + 1);
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
  return out;
}
