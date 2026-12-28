// Run with Node 22+ using node --test tests/th-locale.test.mjs.
// Zero-dependency checks for the Thai locale (#67) and i18n registration.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import de from '../renderer/js/locales/de.js';
import th from '../renderer/js/locales/th.js';

const root = new URL('../', import.meta.url);
const source = readFileSync(new URL('renderer/js/locales/th.js', root), 'utf8');
const placeholders = (text) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
const urls = (text) => (text.match(/https?:\/\/[^\s]+/g) || []).map((u) => u.replace(/[.,;:!?)]+$/, ''));

test('Thai locale covers every reference key with a nonempty string', () => {
  for (const key of Object.keys(de)) assert.ok(key in th, `Missing reference key: ${key}`);
  for (const [key, value] of Object.entries(th)) {
    assert.equal(typeof value, 'string', key);
    assert.ok(value.trim(), key);
    assert.ok(!value.includes('\uFFFD'), key);
  }
});

test('Thai dictionary has no duplicate keys or accidental template literals', () => {
  const entries = [...source.matchAll(/^\s*"(?:[^"\\]|\\.)*"\s*:/gm)];
  assert.equal(entries.length, Object.keys(th).length);
  assert.ok(!source.includes('${'));
});

test('Thai preserves all placeholders, line breaks and URLs', () => {
  for (const [key, value] of Object.entries(th)) {
    assert.deepEqual(placeholders(value), placeholders(key), key);
    assert.equal(value.split('\n').length, key.split('\n').length, key);
    assert.deepEqual(urls(value), urls(key), key);
  }
});

test('Thai is registered once and auto-selected for th-TH', async () => {
  const originalDocument = globalThis.document;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.document = { documentElement: { lang: '' } };
  const setBrowserLang = (value) =>
    Object.defineProperty(globalThis, 'navigator', { value: { language: value }, configurable: true });
  try {
    const i18n = await import('../renderer/js/i18n.js?th-test');
    const entries = i18n.LANGUAGES.filter((l) => l.value === 'th');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].label, 'ไทย');
    setBrowserLang('th-TH');
    i18n.setLanguage('auto');
    assert.equal(i18n.language(), 'th');
    assert.equal(document.documentElement.lang, 'th');
    assert.notEqual(i18n.t('Settings'), 'Settings');
    assert.notEqual(i18n.t('Linked Platforms'), 'Linked Platforms');
  } finally {
    globalThis.document = originalDocument;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  }
});
